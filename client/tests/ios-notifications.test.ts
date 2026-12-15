import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MobileHost } from "../src/MobileHome.js";
import type { RuntimeHost } from "../src/host-registry.js";
import type { NotificationState } from "../src/notifications.js";

const mockState = vi.hoisted(() => ({
  platform: "ios" as "ios" | "android" | "web",
  isNative: true,
  clearDeliveredCalls: [] as Array<{ hostId?: string } | undefined>,
  clearDeliveredError: undefined as unknown,
  unregisterCalls: 0,
  unregisterError: undefined as unknown,
  removeAllCalls: 0,
  removeAllError: undefined as unknown,
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => mockState.isNative,
    getPlatform: () => mockState.platform,
  },
  registerPlugin: (name: string) => {
    if (name === "TaroBotNotificationSettings") {
      return {
        open: async () => undefined,
        clearDelivered: async (options?: { hostId?: string }) => {
          mockState.clearDeliveredCalls.push(options);
          if (mockState.clearDeliveredError !== undefined) throw mockState.clearDeliveredError;
        },
      };
    }
    return new Proxy({}, { get: () => async () => { throw { code: "UNIMPLEMENTED" }; } });
  },
}));

vi.mock("@capacitor/push-notifications", () => ({
  PushNotifications: {
    unregister: async () => {
      mockState.unregisterCalls++;
      if (mockState.unregisterError !== undefined) throw mockState.unregisterError;
    },
    removeAllDeliveredNotifications: async () => {
      mockState.removeAllCalls++;
      if (mockState.removeAllError !== undefined) throw mockState.removeAllError;
    },
  },
}));

vi.mock("../src/unifiedpush.js", () => ({
  hasUnifiedPush: () => false,
  clearUnifiedPush: async () => undefined,
  pushScopeFor: () => ({}),
  pushScopeForHost: () => ({}),
  unifiedState: async () => ({ phase: "idle" }),
  withUnifiedChange: async (_scope: unknown, fn: () => Promise<unknown>) => fn(),
  enableUnifiedPush: async () => undefined,
  UnifiedPush: {},
}));

vi.mock("../src/host-registry.js", () => ({}));
vi.mock("../src/system-push.js", () => ({
  stopSystemPushMaintenance: () => undefined,
}));

vi.mock("../src/mobile-screen-viewer-transport.js", () => ({ hasScreenViewer: () => false }));

vi.mock("../src/i18n.js", () => ({
  setLocale: () => {},
  useLocale: () => "zh",
  t: (key: string, ...values: (string | number | undefined)[]) =>
    key.replace(/\{(\d+)\}/g, (match, index: string) => values[Number(index)] === undefined ? match : String(values[Number(index)])),
  formatList: (items: Iterable<string>) => [...items].join("、"),
}));

import { clearHostPush, clearLocalPush } from "../src/notifications.js";
import { clearIOSDeliveredNotifications } from "../src/notification-system-settings.js";
import { notificationSummary } from "../src/MobileHome.js";
import { enableBlocker } from "../src/NotificationSettings.js";

const HOST_ID = "hub_" + "a".repeat(64);

function makeHost(notifications?: NotificationState, status = "online"): MobileHost {
  return {
    id: HOST_ID,
    name: "Mac mini",
    conversations: [],
    bots: [],
    pins: [],
    connection: { state: { status, notifications } },
  } as unknown as MobileHost;
}

const basePreferences = { enabled: false, quietStart: "", quietEnd: "", timeZone: "UTC" };

describe("iOS delivered notification cleanup", () => {
  beforeEach(() => {
    mockState.platform = "ios";
    mockState.isNative = true;
    mockState.clearDeliveredCalls = [];
    mockState.clearDeliveredError = undefined;
    mockState.unregisterCalls = 0;
    mockState.unregisterError = undefined;
    mockState.removeAllCalls = 0;
    mockState.removeAllError = undefined;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("clearLocalPush uses native clearDelivered on iOS and never rejects before first APNs registration", async () => {
    mockState.removeAllError = new Error("event capacitorDidRegisterForRemoteNotifications not called");
    await expect(clearLocalPush()).resolves.toBeUndefined();
    expect(mockState.unregisterCalls).toBe(1);
    expect(mockState.clearDeliveredCalls).toEqual([{}]);
    expect(mockState.removeAllCalls).toBe(0);
  });

  it("clearLocalPush falls back safely on older iOS shells when removeAllDeliveredNotifications throws before registration", async () => {
    mockState.clearDeliveredError = { code: "UNIMPLEMENTED" };
    mockState.unregisterError = new Error("unregister unavailable");
    mockState.removeAllError = new Error("event capacitorDidRegisterForRemoteNotifications not called");
    await expect(clearLocalPush()).resolves.toBeUndefined();
    expect(mockState.unregisterCalls).toBe(1);
    expect(mockState.clearDeliveredCalls).toEqual([{}]);
    expect(mockState.removeAllCalls).toBe(1);
  });

  it("clearHostPush clears only that Host's delivered notifications on iOS", async () => {
    await expect(clearHostPush({ id: HOST_ID } as RuntimeHost)).resolves.toBeUndefined();
    expect(mockState.clearDeliveredCalls).toEqual([{ hostId: HOST_ID }]);
    expect(mockState.removeAllCalls).toBe(0);
  });

  it("clearHostPush stays safe and does not wipe other hosts on older iOS shells", async () => {
    mockState.clearDeliveredError = { code: "UNIMPLEMENTED" };
    await expect(clearIOSDeliveredNotifications(HOST_ID)).resolves.toBeUndefined();
    expect(mockState.clearDeliveredCalls).toEqual([{ hostId: HOST_ID }]);
    expect(mockState.removeAllCalls).toBe(0);
  });
});

describe("MobileHome platform-aware notificationSummary", () => {
  it("checks only APNs on iOS so UnifiedPush/FCM/WebPush do not mask missing APNs", () => {
    const unifiedOnly = makeHost({
      preferences: basePreferences,
      providers: { apns: false, fcm: false, webpush: false, unifiedpush: true },
    });
    expect(notificationSummary(unifiedOnly, "ios")).toBe("后台推送尚未配置");
    expect(notificationSummary(unifiedOnly, "android")).toBe("未开启 · 点此设置");

    const fcmAndWebpush = makeHost({
      preferences: basePreferences,
      providers: { apns: false, fcm: true, webpush: true, unifiedpush: false },
      vapidPublicKey: "AQID",
    });
    expect(notificationSummary(fcmAndWebpush, "ios")).toBe("后台推送尚未配置");
    expect(notificationSummary(fcmAndWebpush, "android")).toBe("未开启 · 点此设置");
    expect(notificationSummary(fcmAndWebpush, "web")).toBe("未开启 · 点此设置");

    const apnsOnly = makeHost({
      preferences: basePreferences,
      providers: { apns: true, fcm: false, webpush: false, unifiedpush: false },
    });
    expect(notificationSummary(apnsOnly, "ios")).toBe("未开启 · 点此设置");
    expect(notificationSummary(apnsOnly, "android")).toBe("后台推送尚未配置");
    expect(notificationSummary(apnsOnly, "web")).toBe("后台推送尚未配置");
  });

  it("requires vapidPublicKey on web and never claims unconfigured on desktop", () => {
    const webWithoutVapid = makeHost({
      preferences: basePreferences,
      providers: { apns: false, fcm: false, webpush: true, unifiedpush: false },
    });
    expect(notificationSummary(webWithoutVapid, "web")).toBe("后台推送尚未配置");
    expect(notificationSummary(webWithoutVapid, "macos")).toBe("未开启 · 点此设置");
    expect(notificationSummary(webWithoutVapid, "windows")).toBe("未开启 · 点此设置");
  });
});

describe("NotificationSettings iOS APNs topic enableBlocker", () => {
  it("blocks upfront when the Host lacks apnsTopics or omits the installed App topic", () => {
    const noTopics: NotificationState = {
      preferences: basePreferences,
      providers: { apns: true, fcm: false, webpush: false, unifiedpush: false },
    };
    expect(enableBlocker("ios", noTopics, undefined, "com.tarobot.client")).toEqual({
      title: "主机无法向此 App 推送",
      detail: "请先更新主机，再重新检查。消息仍会正常同步。",
      recheck: true,
    });

    const legacyOnly: NotificationState = {
      preferences: basePreferences,
      providers: { apns: true, fcm: false, webpush: false, unifiedpush: false },
      apnsTopics: ["com.tarocub.client"],
    };
    expect(enableBlocker("ios", legacyOnly, undefined, "com.tarobot.client")).toEqual({
      title: "主机无法向此 App 推送",
      detail: "请让主机管理员在 APNs 配置中允许此 App 的标识，再重新检查。消息仍会正常同步。",
      recheck: true,
    });

    const allowed: NotificationState = {
      preferences: basePreferences,
      providers: { apns: true, fcm: false, webpush: false, unifiedpush: false },
      apnsTopics: ["com.tarocub.client", "com.tarobot.client"],
    };
    expect(enableBlocker("ios", allowed, undefined, "com.tarobot.client")).toBeUndefined();
  });
});
