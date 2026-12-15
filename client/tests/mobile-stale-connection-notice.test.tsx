import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { HubConnection } from "../src/connection.js";
import { connectionErrorMessage } from "../src/connection-verification.js";
import type { RouteDiagnosis } from "../src/route-diagnostics.js";

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useSyncExternalStore: <T,>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ) => actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot ?? getSnapshot),
  };
});
vi.mock("../src/mobile-screen-viewer-transport.js", () => ({ hasScreenViewer: () => false }));
vi.mock("../src/i18n.js", () => ({
  setLocale: () => {},
  useLocale: () => "zh",
  t: (key: string, ...values: (string | number | undefined)[]) =>
    key.replace(/\{(\d+)\}/g, (match, index: string) => values[Number(index)] === undefined ? match : String(values[Number(index)])),
  formatList: (items: Iterable<string>) => [...items].join("、"),
}));

import { MobileHome } from "../src/MobileHome.js";

function makeConnection(flags: {
  isRevoked?: boolean;
  isPairingRequired?: boolean;
  isAuthRejected?: boolean;
  isClosed?: boolean;
  error?: string;
  routeDiagnosis?: RouteDiagnosis;
}): HubConnection {
  const isReadOnly = Boolean(flags.isRevoked || flags.isPairingRequired);
  return {
    sessionEpoch: 1,
    state: {
      status: "offline" as const,
      bots: [],
      avatars: [],
      outbox: 0,
      cacheRevision: 1,
      error: flags.error,
      routeDiagnosis: flags.routeDiagnosis,
    },
    identity: { deviceId: "d1", name: "Phone", platform: "ios", publicKey: "pk", hubPublicKey: "hub-key", routes: [] },
    cache: { subscribeDrafts: () => () => {}, draftPreview: async () => "" },
    isReadOnly,
    isRevoked: Boolean(flags.isRevoked),
    isPairingRequired: Boolean(flags.isPairingRequired),
    isAuthRejected: Boolean(flags.isAuthRejected),
    isClosed: Boolean(flags.isClosed),
    isNetworkBlocked: false,
    subscribe: () => () => {},
    resume: () => {},
  } as unknown as HubConnection;
}

describe("MobileHome HomeConnectionNotice stale-connection display (issue #754)", () => {
  it.each([
    {
      label: "signed revocation",
      flags: { isRevoked: true, isClosed: true, error: "此设备已被吊销，请重新配对" },
      expectedReason: "此设备已被吊销，请重新配对",
    },
    {
      label: "Host-forgotten device (authRejected)",
      flags: { isAuthRejected: true, error: connectionErrorMessage("untrusted_device") },
      expectedReason: "此主机不再信任这台设备的旧授权",
    },
    {
      label: "retired installation (pairingRequired)",
      flags: { isPairingRequired: true, isClosed: true, error: connectionErrorMessage("device_pairing_required") },
      expectedReason: "此安装不能使用旧的设备授权",
    },
    {
      label: "replaced/re-keyed Host (standalone identity-mismatch)",
      flags: {
        error: connectionErrorMessage("tls_identity_mismatch"),
        routeDiagnosis: {
          code: "identity-mismatch" as const,
          message: connectionErrorMessage("tls_identity_mismatch"),
          actionRequired: true,
        },
      },
      expectedReason: "主机身份校验未通过",
    },
    {
      label: "Host-forgotten device superseded by identity-mismatch",
      flags: {
        isAuthRejected: true,
        error: connectionErrorMessage("tls_identity_mismatch"),
        routeDiagnosis: {
          code: "identity-mismatch" as const,
          message: connectionErrorMessage("tls_identity_mismatch"),
          actionRequired: true,
        },
      },
      expectedReason: "主机身份校验未通过",
    },
    {
      label: "cache mismatch (closed)",
      flags: { isClosed: true, error: connectionErrorMessage("host_cache_identity_mismatch") },
      expectedReason: "本地缓存不一致",
    },
  ])("surfaces $label reason and host management action instead of hiding reason or spinning", ({ flags, expectedReason }) => {
    const connection = makeConnection(flags);
    const html = renderToStaticMarkup(
      <MobileHome
        hosts={[{ id: "hub_a", name: "Studio Mac", connection, conversations: [], activity: {}, pins: [], bots: [] }]}
        activeHostId="hub_a"
        tab="messages"
        setTab={() => {}}
        select={() => {}}
        newChat={() => {}}
        settingsBot={() => {}}
        create={() => {}}
        selectHost={() => {}}
        open={() => {}}
        searchHistory={() => {}}
      />,
    );

    expect(html).toContain("未连接到「Studio Mac」");
    expect(html).not.toContain("正在连接「Studio Mac」");
    expect(html).toContain("主机管理");
    expect(html).toContain(expectedReason);
    expect(html).not.toContain("host_cache_identity_mismatch");
  });
});
