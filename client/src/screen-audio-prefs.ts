import type { ScreenStatus } from "../../src/client-protocol/remote-screen.js";
import type { ScreenRtcAudioReason } from "../../src/client-protocol/screen-rtc.js";
import { t } from "./i18n.js";
import type { ViewerRtcProgress } from "./remote-screen-viewer.js";
import type { ScreenTransportPreference } from "./screen-transport-preference.js";

export const SCREEN_AUDIO_PREFS_KEY = "tarobird.screenAudioPrefs.v1";

export type ScreenAudioPref = {
  /** Whether the viewer wants to hear the controlled computer's sound. Defaults to false. */
  enabled: boolean;
};

export const DEFAULT_SCREEN_AUDIO_PREF: Readonly<ScreenAudioPref> = Object.freeze({
  enabled: false,
});

function normalizePref(raw: unknown): ScreenAudioPref {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_SCREEN_AUDIO_PREF };
  const record = raw as Record<string, unknown>;
  return { enabled: record.enabled === true };
}

function defaultStorage(): Pick<Storage, "getItem" | "setItem"> | undefined {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : undefined;
  } catch {
    return undefined;
  }
}

function readAllPrefs(storage?: Pick<Storage, "getItem">): Record<string, ScreenAudioPref> {
  const store = storage ?? defaultStorage();
  if (!store) return {};
  try {
    const raw = store.getItem(SCREEN_AUDIO_PREFS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, ScreenAudioPref> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof key === "string" && key.length > 0 && key.length <= 256) {
        out[key] = normalizePref(value);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function readScreenAudioPref(hostKey: string, storage?: Pick<Storage, "getItem">): ScreenAudioPref {
  if (!hostKey) return { ...DEFAULT_SCREEN_AUDIO_PREF };
  const all = readAllPrefs(storage);
  return all[hostKey] ? { ...all[hostKey] } : { ...DEFAULT_SCREEN_AUDIO_PREF };
}

export function writeScreenAudioPref(
  hostKey: string,
  patch: Partial<ScreenAudioPref>,
  storage?: Pick<Storage, "getItem" | "setItem">,
): ScreenAudioPref {
  const store = storage ?? defaultStorage();
  const current = readScreenAudioPref(hostKey, store);
  const next: ScreenAudioPref = {
    enabled: patch.enabled !== undefined ? patch.enabled === true : current.enabled,
  };
  if (hostKey && store) {
    const all = readAllPrefs(store);
    all[hostKey] = next;
    // Keep storage bounded to recent Hosts.
    const keys = Object.keys(all);
    while (keys.length > 64) {
      const oldest = keys.shift();
      if (oldest && oldest !== hostKey) delete all[oldest];
    }
    try {
      store.setItem(SCREEN_AUDIO_PREFS_KEY, JSON.stringify(all));
    } catch {
      /* blocked storage keeps in-memory preference */
    }
  }
  return next;
}

export type ScreenAudioReasonCode =
  | "host_outdated"
  | "target_unsupported"
  | "host_disabled"
  | "tcp_selected"
  | "udp_required"
  | "capture_failed";

export type ScreenAudioAvailabilityInput = {
  hostAudioAvailable: boolean;
  audioStatus?: ScreenStatus["audioStatus"];
  desktopOnline?: boolean;
  udpEnabled?: boolean;
  transportPreference?: ScreenTransportPreference;
  connected: boolean;
  udpConnected: boolean;
  hasAudioChannel?: boolean;
  rtcProgress?: ViewerRtcProgress;
  audioReason?: ScreenRtcAudioReason;
};

export type ScreenAudioAvailability = {
  available: boolean;
  reasonCode?: ScreenAudioReasonCode;
};

export function resolveScreenAudioAvailability(input: ScreenAudioAvailabilityInput): ScreenAudioAvailability {
  if (!input.hostAudioAvailable) {
    return { available: false, reasonCode: "host_outdated" };
  }
  if (input.audioReason === "screen_audio_unsupported" || (input.desktopOnline !== false && input.audioStatus && !input.audioStatus.targetSupported)) {
    return { available: false, reasonCode: "target_unsupported" };
  }
  if (input.audioReason === "screen_audio_not_allowed" || (input.audioStatus && !input.audioStatus.allowed)) {
    return { available: false, reasonCode: "host_disabled" };
  }
  if (input.transportPreference === "tcp") {
    return { available: false, reasonCode: "tcp_selected" };
  }
  if (!input.connected && input.udpEnabled === undefined && !input.audioStatus) {
    return { available: false };
  }
  const udpSettledTcp = input.connected && !input.udpConnected && input.rtcProgress !== "waiting" && input.rtcProgress !== "trying";
  const staleUdpRequired = input.audioReason === "screen_audio_udp_required" && input.udpConnected && input.hasAudioChannel === true;
  if (input.udpEnabled === false || udpSettledTcp || (input.audioReason === "screen_audio_udp_required" && !staleUdpRequired)) {
    return { available: false, reasonCode: "udp_required" };
  }
  if (input.audioReason === "screen_audio_capture_failed" || input.audioReason === "screen_audio_capture_ended") {
    return { available: true, reasonCode: "capture_failed" };
  }
  return { available: true };
}

export function screenAudioReasonLabel(code?: ScreenAudioReasonCode): string {
  switch (code) {
    case "host_outdated": return t("主机版本过旧，更新主机后可共享声音");
    case "target_unsupported": return t("被控电脑的系统或 App 版本暂不支持共享声音");
    case "host_disabled": return t("被控电脑未允许共享声音");
    case "tcp_selected": return t("当前已选 TCP，声音仅在 UDP 下可用");
    case "udp_required": return t("声音仅在 UDP 下可用");
    case "capture_failed": return t("被控电脑未能采集系统声音，请检查系统音频权限后重试");
    default: return "";
  }
}
