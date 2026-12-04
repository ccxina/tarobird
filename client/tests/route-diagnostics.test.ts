import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientCache, Identity } from "../src/storage.js";
import { setLocale } from "../src/i18n.js";
import { connectionErrorMessage, nativeLifecycleErrorCode } from "../src/connection-verification.js";
import { pairingInviteError } from "../src/pairing-invite-errors.js";
import { classifyRouteKind, classifyRouteTransportFailure, diagnoseRouteFailures, routeDiagnosisMessage, routeHealthStatusLabel } from "../src/route-diagnostics.js";

const io = vi.hoisted(() => ({ socket: vi.fn(), fetch: vi.fn() }));
vi.mock("../src/storage.js", () => ({ cache: {}, ClientCache: class {}, defaultPreferences: {} }));
vi.mock("../src/identity.js", () => ({ randomNonce: () => "fixture-nonce" }));
vi.mock("../src/transport.js", () => ({ hubSocket: io.socket, hubFetch: io.fetch, usesPinnedTransport: () => true }));
import { HubConnection } from "../src/connection.js";

describe("route-diagnostics", () => {
  beforeEach(() => {
    vi.stubGlobal("document", { documentElement: { lang: "zh-CN" } });
  });
  afterEach(() => {
    setLocale("zh");
    vi.unstubAllGlobals();
  });

  it("classifies Tailscale, LAN, loopback, VPS, and public routes accurately", () => {
    expect(classifyRouteKind({ name: "Direct", url: "https://100.64.0.1:8788" })).toBe("tailscale");
    expect(classifyRouteKind({ name: "Direct", url: "https://macmini.tailnet." + "ts.net:8788" })).toBe("tailscale");
    expect(classifyRouteKind({ name: "Direct", url: "https://[fd7a:115c:a1e0::1]:8788" })).toBe("tailscale");
    expect(classifyRouteKind({ name: "Tailscale", url: "https://primary.invalid" })).toBe("tailscale");
    expect(classifyRouteKind({ name: "Direct", url: "https://192.168.1.100:8788" })).toBe("lan");
    expect(classifyRouteKind({ name: "Direct", url: "https://10.0.0.5:8788" })).toBe("lan");
    expect(classifyRouteKind({ name: "Direct", url: "https://172.16.5.2:8788" })).toBe("lan");
    expect(classifyRouteKind({ name: "Direct", url: "https://127.0.0.1:8788" })).toBe("loopback");
    expect(classifyRouteKind({ name: "Direct", url: "http://localhost:8788" })).toBe("loopback");
    expect(classifyRouteKind({ name: "VPS", url: "https://relay.example.test" })).toBe("vps");
    expect(classifyRouteKind({ name: "Direct", url: "https://hub.example.test" })).toBe("public");
  });

  it("classifies transport failure signals across native and web layers", () => {
    expect(classifyRouteTransportFailure("local_network_permission_denied")).toBe("local-network-denied");
    expect(classifyRouteTransportFailure(new Error("Local network prohibited"))).toBe("local-network-denied");
    expect(classifyRouteTransportFailure("native_network_offline")).toBe("client-offline");
    expect(classifyRouteTransportFailure("native_connection_refused")).toBe("connection-refused");
    expect(classifyRouteTransportFailure(new Error("connect ECONNREFUSED 100.64.0.1:8788"))).toBe("connection-refused");
    expect(classifyRouteTransportFailure("native_dns_failed")).toBe("dns-failed");
    expect(classifyRouteTransportFailure("native_host_unreachable")).toBe("host-unreachable");
    expect(classifyRouteTransportFailure(new DOMException("The operation timed out", "TimeoutError"))).toBe("timeout");
    expect(classifyRouteTransportFailure("native_request_timeout")).toBe("timeout");
    expect(classifyRouteTransportFailure("native_tls_untrusted")).toBe("tls-untrusted");
    expect(classifyRouteTransportFailure("tls_connection_failed")).toBe("unreachable");
    expect(classifyRouteTransportFailure(new TypeError("Failed to fetch"))).toBe("unreachable");
  });

  it("explains Tailscale unreachable, refused, and DNS failures without blaming unchecked causes (zh & en)", () => {
    const tailscaleRoute = { name: "Tailscale" as const, url: "https://100.64.0.1:8788" };
    for (const locale of ["zh", "en"] as const) {
      setLocale(locale);
      const unreachable = diagnoseRouteFailures([{ route: tailscaleRoute, error: "native_request_timeout" }], { context: "pairing", online: true });
      expect(unreachable.code).toBe("tailscale-unreachable");
      expect(unreachable.actionRequired).toBe(false);
      expect(unreachable.message).toMatch(/Tailscale/);
      expect(unreachable.message).not.toMatch(/本地网络|Local Network permission|Wi-Fi/i);

      const refused = diagnoseRouteFailures([{ route: tailscaleRoute, error: "native_connection_refused" }], { context: "paired", hostName: "macmini", online: true });
      expect(refused.code).toBe("tailscale-refused");
      expect(refused.message).toContain("macmini");
      expect(refused.message).toMatch(/TaroBird/);

      const dns = diagnoseRouteFailures([{ route: { name: "Tailscale", url: "https://macmini.tailnet." + "ts.net:8788" }, error: "native_dns_failed" }], { context: "pairing", online: true });
      expect(dns.code).toBe("tailscale-dns-failed");
      expect(dns.message).toMatch(/Tailscale/);
    }
  });

  it("explains LAN away-from-Wi-Fi, configured remote options, refused host, and iOS local network permission denied", () => {
    const lan = { name: "Direct" as const, url: "https://192.168.1.100:8788" };
    const tailscale = { name: "Tailscale" as const, url: "https://100.64.0.1:8788" };
    const vps = { name: "VPS" as const, url: "https://relay.example.test" };

    for (const locale of ["zh", "en"] as const) {
      setLocale(locale);
      const away = diagnoseRouteFailures([{ route: lan, error: "native_request_timeout" }], { context: "pairing", online: true });
      expect(away.code).toBe("lan-unreachable");
      expect(away.message).toMatch(/Wi-Fi/);
      expect(away.message).toMatch(/Tailscale/);
      expect(away.message).toMatch(/VPS/);
      expect(away.message).not.toMatch(/本地网络|Local Network permission/);

      const withUnprobed = diagnoseRouteFailures([{ route: lan, error: "native_request_timeout" }], { context: "paired", hostName: "macmini", configuredRoutes: [lan, tailscale, vps], online: true });
      expect(withUnprobed.code).toBe("lan-unreachable");
      expect(withUnprobed.message).toMatch(/Tailscale/);
      expect(withUnprobed.message).toMatch(/VPS/);

      const bothChecked = diagnoseRouteFailures([
        { route: lan, error: "native_request_timeout" },
        { route: tailscale, error: "native_request_timeout" },
      ], { context: "paired", hostName: "macmini", configuredRoutes: [lan, tailscale], online: true });
      expect(bothChecked.code).toBe("lan-and-tailscale-unreachable");
      expect(bothChecked.message).toContain("macmini");

      const denied = diagnoseRouteFailures([{ route: lan, error: "local_network_permission_denied" }], { context: "pairing", online: true });
      expect(denied.code).toBe("local-network-denied");
      expect(denied.actionRequired).toBe(true);
      expect(denied.message).toMatch(/本地网络|Local Network permission/);

      const refused = diagnoseRouteFailures([{ route: lan, error: "native_connection_refused" }], { context: "paired", hostName: "macmini", online: true });
      expect(refused.code).toBe("lan-refused");
      expect(refused.message).toContain("macmini");
    }
    expect(connectionErrorMessage("local_network_permission_denied")).toMatch(/Local Network permission/);
  });

  it("detects client offline, loopback host down, verification failures, and invite code errors", () => {
    const tailscale = { name: "Tailscale" as const, url: "https://100.64.0.1:8788" };
    const loopback = { name: "Direct" as const, url: "https://127.0.0.1:8788" };

    setLocale("zh");
    expect(diagnoseRouteFailures([{ route: tailscale, error: "native_network_offline" }], { context: "pairing", online: true }).code).toBe("client-offline");
    expect(diagnoseRouteFailures([{ route: tailscale, error: "native_request_timeout" }], { context: "paired", hostName: "macmini", online: false }).code).toBe("client-offline");
    expect(diagnoseRouteFailures([{ route: loopback, error: "native_connection_refused" }], { context: "paired", hostName: "macmini", online: false }).code).toBe("loopback-unreachable");

    const mismatch = diagnoseRouteFailures([{ route: tailscale, error: "tls_identity_mismatch" }], { context: "pairing", online: true });
    expect(mismatch.code).toBe("identity-mismatch");
    expect(mismatch.actionRequired).toBe(true);

    expect(pairingInviteError("pairing_invite_expired")).toMatch(/已过期或失效/);
    expect(pairingInviteError("pairing_invite_invalid")).toMatch(/已过期或失效/);
    expect(pairingInviteError("pairing_invite_used")).toMatch(/已用于另一份设备申请/);
    setLocale("en");
    expect(pairingInviteError("pairing_invite_expired")).toMatch(/expired or is no longer valid/);

    expect(routeHealthStatusLabel({ url: tailscale.url, status: "unreachable", reason: "local-network-denied" }).label).toBe("Local network permission denied");
    expect(routeHealthStatusLabel({ url: tailscale.url, status: "unreachable", reason: "connection-refused" }).label).toBe("Host refused connection");
  });

  it("never blames iOS local network permission for non-LAN routes and prioritizes positive network evidence over navigator.onLine === false", () => {
    const tailscale = { name: "Tailscale" as const, url: "https://100.64.0.1:8788" };
    const lan = { name: "Direct" as const, url: "https://192.168.1.100:8788" };

    setLocale("zh");
    expect(classifyRouteTransportFailure("local_network_permission_denied", tailscale)).toBe("host-unreachable");
    expect(classifyRouteTransportFailure("local_network_permission_denied", lan)).toBe("local-network-denied");
    const tsEperm = diagnoseRouteFailures([{ route: tailscale, error: "local_network_permission_denied" }], { context: "pairing", online: true });
    expect(tsEperm.code).toBe("tailscale-unreachable");
    expect(tsEperm.actionRequired).toBe(false);
    expect(tsEperm.message).not.toMatch(/本地网络|Local Network permission/);

    const refusedOffline = diagnoseRouteFailures([{ route: lan, error: "native_connection_refused" }], { context: "pairing", online: false });
    expect(refusedOffline.code).toBe("lan-refused");
    expect(refusedOffline.message).not.toMatch(/未连接到网络/);

    const untrustedOffline = diagnoseRouteFailures([{ route: lan, error: "native_tls_untrusted" }], { context: "pairing", online: false });
    expect(untrustedOffline.code).toBe("tls-untrusted");
    expect(untrustedOffline.actionRequired).toBe(true);

    // Re-translating a stored diagnosis updates both message text and default host fallback.
    const unnamed = diagnoseRouteFailures([{ route: tailscale, error: "native_request_timeout" }], { context: "paired", online: true });
    expect(routeDiagnosisMessage(unnamed)).toContain("此主机");
    setLocale("en");
    expect(routeDiagnosisMessage(unnamed)).toContain("this host");
    expect(routeDiagnosisMessage(unnamed)).toMatch(/Cannot reach .* over Tailscale/);
    expect(routeDiagnosisMessage(unnamed, "macmini")).toContain("macmini");

    expect(nativeLifecycleErrorCode("native_transport_unavailable")).toBe("native_transport_unavailable");
    expect(connectionErrorMessage("native_transport_unavailable")).toMatch(/reopen TaroBird/i);
  });

  it("surfaces Tailscale and Lucky/forwarded TLS-untrusted causes even when LAN times out and distinguishes hostname mismatch (#342)", () => {
    const lan = { name: "Direct" as const, url: "https://192.168.1.100:8788" };
    const tailscale = { name: "Tailscale" as const, url: `https://${["100", "64", "0", "5"].join(".")}:8788` };
    const lucky = { name: "Direct" as const, url: "https://lucky.example.org:18443" };

    for (const locale of ["zh", "en"] as const) {
      setLocale(locale);
      // Mixed LAN timeout + Tailscale untrusted must NOT be hidden behind generic lan-and-tailscale-unreachable.
      const mixedTs = diagnoseRouteFailures([
        { route: lan, error: "native_request_timeout" },
        { route: tailscale, error: "native_tls_untrusted" },
      ], { context: "paired", hostName: "example-host", online: true });
      expect(mixedTs.code).toBe("tls-untrusted");
      expect(mixedTs.actionRequired).toBe(true);
      expect(mixedTs.message).toMatch(/Tailscale/);

      // Forwarded / Lucky endpoint with untrusted cert gives forwarding-specific guidance.
      const luckyUntrusted = diagnoseRouteFailures([
        { route: lan, error: "native_request_timeout" },
        { route: lucky, error: "native_tls_untrusted" },
      ], { context: "paired", hostName: "example-host", online: true });
      expect(luckyUntrusted.code).toBe("tls-untrusted");
      expect(luckyUntrusted.actionRequired).toBe(true);
      expect(luckyUntrusted.message).toMatch(/Lucky|TLS/);

      // Distinct SAN/hostname mismatch stays hostname-mismatch (never collapsed into tls-untrusted).
      const sanMismatch = diagnoseRouteFailures([
        { route: lucky, error: "native_tls_hostname_mismatch" },
      ], { context: "paired", hostName: "example-host", online: true });
      expect(sanMismatch.code).toBe("hostname-mismatch");
      expect(sanMismatch.actionRequired).toBe(true);
    }
  });

  it("distinguishes Flow A (direct Tailscale pairing) vs Flow B (paired LAN->Tailscale) and missing-CA vs present-CA tls-untrusted across locales (#370)", () => {
    const lan = { name: "Direct" as const, url: "https://192.168.1.100:8788", certificateAuthority: "A".repeat(120) };
    const tsNoCa = { name: "Tailscale" as const, url: "https://100.64.0.1:8788" };
    const tsWithCa = { name: "Tailscale" as const, url: "https://100.64.0.1:8788", certificateAuthority: "B".repeat(120) };
    const tsV6NoCa = { name: "Tailscale" as const, url: "https://[fd7a:115c:a1e0::1]:8788" };

    for (const locale of ["zh", "en", "ja"] as const) {
      setLocale(locale);

      // Flow A (pairing) + Tailscale IP without CA -> guides to Add Device -> Tailscale QR / full pairing info.
      const pairNoCa = diagnoseRouteFailures([{ route: tsNoCa, error: "native_tls_untrusted" }], { context: "pairing", online: true });
      expect(pairNoCa.code).toBe("tls-untrusted");
      expect(pairNoCa.actionRequired).toBe(true);
      expect(pairNoCa.message).toMatch(/Tailscale/);
      expect(pairNoCa.message).not.toMatch(/扫描二维码更新连接|Scan QR to update connection|QR コードをスキャンして接続を更新/);

      // Flow A (pairing) + Tailscale IP WITH CA -> does NOT blame manual URL entry; guides to fresh Tailscale QR & listener check.
      const pairWithCa = diagnoseRouteFailures([{ route: tsWithCa, error: "native_tls_untrusted" }], { context: "pairing", online: true });
      expect(pairWithCa.code).toBe("tls-untrusted");
      expect(pairWithCa.actionRequired).toBe(true);
      expect(pairWithCa.message).not.toBe(pairNoCa.message);
      expect(pairWithCa.message).not.toMatch(/手动输入|manually|手動入力/);

      // Flow B (paired) + mixed LAN timeout + manual Tailscale IP (no CA) -> surfaces tls-untrusted with Add Device -> Tailscale + QR update / owner-only LAN sync.
      const pairedMixedNoCa = diagnoseRouteFailures([
        { route: lan, error: "native_request_timeout" },
        { route: tsV6NoCa, error: "native_tls_untrusted" },
      ], { context: "paired", hostName: "macmini", online: true });
      expect(pairedMixedNoCa.code).toBe("tls-untrusted");
      expect(pairedMixedNoCa.actionRequired).toBe(true);
      expect(pairedMixedNoCa.message).toMatch(/扫描二维码更新连接|Scan QR to update connection|QR コードをスキャンして接続を更新/);
      expect(pairedMixedNoCa.message).toMatch(/所有者|owner|所有者/);
      expect(pairedMixedNoCa.message).toMatch(/成员|member|メンバー/);

      // Flow B (paired) + Tailscale WITH CA (e.g. host CA rotated / stale saved CA) -> guides to fresh Tailscale QR update without blaming manual edit.
      const pairedWithCa = diagnoseRouteFailures([
        { route: lan, error: "native_request_timeout" },
        { route: tsWithCa, error: "native_tls_untrusted" },
      ], { context: "paired", hostName: "macmini", online: true });
      expect(pairedWithCa.code).toBe("tls-untrusted");
      expect(pairedWithCa.actionRequired).toBe(true);
      expect(pairedWithCa.message).not.toBe(pairedMixedNoCa.message);
      expect(pairedWithCa.message).toMatch(/扫描二维码更新连接|Scan QR to update connection|QR コードをスキャンして接続を更新/);
      expect(pairedWithCa.message).not.toMatch(/手动填写|manually entered|手動入力/);

      // Dual-probe v2 QR: LAN local_network_permission_denied MUST NOT hide observed Tailscale tls-untrusted + QR recovery.
      const lanDeniedPlusTsUntrusted = diagnoseRouteFailures([
        { route: lan, error: "local_network_permission_denied" },
        { route: tsWithCa, error: "native_tls_untrusted" },
      ], { context: "pairing", online: true });
      expect(lanDeniedPlusTsUntrusted.code).toBe("local-network-denied");
      expect(lanDeniedPlusTsUntrusted.actionRequired).toBe(true);
      expect(lanDeniedPlusTsUntrusted.message).toMatch(/本地网络|Local Network|ローカルネットワーク/);
      expect(lanDeniedPlusTsUntrusted.message).toMatch(/Tailscale/);
      expect(lanDeniedPlusTsUntrusted.message).toMatch(/证书不受信任|TLS certificate is not trusted|TLS 証明書が信頼されていません/);

      // Paired dual-probe: LAN local_network_permission_denied + manual Tailscale IP (no CA) preserves BOTH causes & owner/member guidance.
      const pairedLanDeniedPlusTsNoCa = diagnoseRouteFailures([
        { route: lan, error: "local_network_permission_denied" },
        { route: tsNoCa, error: "native_tls_untrusted" },
      ], { context: "paired", hostName: "macmini", online: true });
      expect(pairedLanDeniedPlusTsNoCa.code).toBe("local-network-denied");
      expect(pairedLanDeniedPlusTsNoCa.message).toMatch(/本地网络|Local Network|ローカルネットワーク/);
      expect(pairedLanDeniedPlusTsNoCa.message).toMatch(/扫描二维码更新连接|Scan QR to update connection|QR コードをスキャンして接続を更新/);
      expect(pairedLanDeniedPlusTsNoCa.message).toMatch(/所有者|owner|所有者/);

      // Confirmed host identity mismatch keeps highest priority even when LAN local network permission is denied.
      const identityWins = diagnoseRouteFailures([
        { route: lan, error: "local_network_permission_denied" },
        { route: tsWithCa, error: "tls_identity_mismatch" },
      ], { context: "pairing", online: true });
      expect(identityWins.code).toBe("identity-mismatch");

      // Three-route mix: LAN local_network_permission_denied + Tailscale tls-untrusted + VPS tls-untrusted
      // MUST retain Tailscale QR recovery alongside LAN permission and relay/public untrusted notice.
      const vps = { name: "VPS" as const, url: "https://relay.example.test" };
      const threeRouteMix = diagnoseRouteFailures([
        { route: lan, error: "local_network_permission_denied" },
        { route: tsWithCa, error: "native_tls_untrusted" },
        { route: vps, error: "native_tls_untrusted" },
      ], { context: "pairing", online: true });
      expect(threeRouteMix.code).toBe("local-network-denied");
      expect(threeRouteMix.actionRequired).toBe(true);
      expect(threeRouteMix.message).toMatch(/本地网络|Local Network|ローカルネットワーク/);
      expect(threeRouteMix.message).toMatch(/Tailscale/);
      expect(threeRouteMix.message).toMatch(/中转|relay|中継/);

      // Paired Tailscale (no CA) + LAN both tls-untrusted keeps Tailscale QR recovery AND notes LAN untrusted.
      const tsAndLanUntrusted = diagnoseRouteFailures([
        { route: lan, error: "native_tls_untrusted" },
        { route: tsNoCa, error: "native_tls_untrusted" },
      ], { context: "paired", hostName: "macmini", online: true });
      expect(tsAndLanUntrusted.code).toBe("tls-untrusted");
      expect(tsAndLanUntrusted.message).toMatch(/Tailscale/);
      expect(tsAndLanUntrusted.message).toMatch(/扫描二维码更新连接|Scan QR to update connection|QR コードをスキャンして接続を更新/);
      expect(tsAndLanUntrusted.message).toMatch(/局域网|LAN/);
    }
  });
});

describe("HubConnection route diagnostics", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("document", { documentElement: { lang: "zh-CN" }, get hidden() { return false; }, get visibilityState() { return "visible"; }, hasFocus: () => true, removeEventListener: () => {} });
    vi.stubGlobal("window", { removeEventListener: () => {} });
    vi.stubGlobal("navigator", { onLine: true });
  });
  afterEach(() => {
    setLocale("zh");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const makeConnection = (routes: Identity["routes"]) => {
    const identity: Identity = { deviceId: "fixture", name: "Fixture", publicKey: "fixture", hubPublicKey: "trusted", routes };
    const cache = { outbox: vi.fn().mockResolvedValue([]), saveIdentityRoutes: vi.fn().mockResolvedValue(undefined) };
    return new HubConnection(identity, cache as unknown as ClientCache, () => "macmini");
  };

  it("publishes tailscale-unreachable, lan-unreachable, and local-network-denied diagnoses on failed route probes", async () => {
    const tailscale = { name: "Tailscale" as const, url: "https://100.64.0.1:8788" };
    const lan = { name: "Direct" as const, url: "https://192.168.1.100:8788" };

    const tsConn = makeConnection([tailscale]);
    io.fetch.mockRejectedValue(new Error("native_request_timeout"));
    await (Reflect.get(tsConn, "connect") as () => Promise<void>).call(tsConn);
    expect(tsConn.state.routeDiagnosis?.code).toBe("tailscale-unreachable");
    expect(tsConn.state.error).toContain("macmini");
    expect(tsConn.state.error).toContain("Tailscale");
    expect(tsConn.state.routeHealth).toEqual([{ url: tailscale.url, status: "unreachable", reason: "timeout" }]);
    tsConn.close();

    const lanConn = makeConnection([lan]);
    io.fetch.mockRejectedValue(new Error("local_network_permission_denied"));
    await (Reflect.get(lanConn, "connect") as () => Promise<void>).call(lanConn);
    expect(lanConn.state.routeDiagnosis?.code).toBe("local-network-denied");
    expect(lanConn.state.routeDiagnosis?.actionRequired).toBe(true);
    expect(lanConn.state.error).toMatch(/本地网络/);
    lanConn.close();
  });

  it("keeps working fallback routes unchanged, clears prior routeDiagnosis when a probe succeeds, and preserves subsequent WS errors", async () => {
    const lan = { name: "Direct" as const, url: "https://192.168.1.100:8788" };
    const tailscale = { name: "Tailscale" as const, url: "https://100.64.0.1:8788" };
    const conn = makeConnection([lan, tailscale]);

    // First probe fails all routes and sets routeDiagnosis.
    io.fetch.mockRejectedValue(new Error("native_request_timeout"));
    await (Reflect.get(conn, "connect") as () => Promise<void>).call(conn);
    expect(conn.state.routeDiagnosis?.code).toBe("lan-and-tailscale-unreachable");
    expect(conn.state.error).toContain("macmini");

    // Re-translating stored routeDiagnosis reflects locale switches immediately.
    setLocale("en");
    expect(routeDiagnosisMessage(conn.state.routeDiagnosis)).toContain("macmini");
    expect(routeDiagnosisMessage(conn.state.routeDiagnosis)).toMatch(/Neither the local network nor the Tailscale route/);
    setLocale("zh");

    // Subsequent probe succeeds on Tailscale: clears routeDiagnosis and its error BEFORE ready.
    const socket = { readyState: 1, send: vi.fn(), close: vi.fn(), onmessage: null as ((event: { data: string }) => void) | null };
    io.socket.mockReturnValue(socket);
    io.fetch.mockImplementation(async (url: string) => {
      if (url === lan.url) throw new Error("native_request_timeout");
      return Response.json({ ok: true, publicKey: "trusted" });
    });
    const pending = (Reflect.get(conn, "connect") as () => Promise<void>).call(conn);
    await vi.advanceTimersByTimeAsync(250);
    await pending;
    expect(conn.state.route?.url).toBe(tailscale.url);
    expect(conn.state.routeDiagnosis).toBeUndefined();
    expect(conn.state.error).toBeUndefined();
    expect(io.socket).toHaveBeenCalledWith(tailscale.url, "trusted");

    // A subsequent WS error (e.g. rate_limited) must surface without stale routeDiagnosis hiding it.
    socket.onmessage?.({ data: JSON.stringify({ v: 1, type: "error", code: "rate_limited" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.state.routeDiagnosis).toBeUndefined();
    expect(conn.state.error).toContain("连接尝试过于频繁");

    // Updating routes also clears any prior routeDiagnosis immediately.
    io.fetch.mockRejectedValue(new Error("native_request_timeout"));
    await (Reflect.get(conn, "connect") as () => Promise<void>).call(conn);
    expect(conn.state.routeDiagnosis?.code).toBe("lan-and-tailscale-unreachable");
    await conn.updateRoutes([tailscale]);
    expect(conn.state.routeDiagnosis).toBeUndefined();
    conn.close();
  });
});
