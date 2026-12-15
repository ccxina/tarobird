import { useEffect, useRef, useState } from "react";
import { invoke } from "./desktop-bridge.js";
import { mergeNetworkInviteRoute } from "./network-routes.js";
import type { HubConnection } from "./connection.js";
import type { Route } from "./storage.js";
import {
  HOST_ROUTES_PATH,
  HOST_LAN_SELECTION_PATH,
  HOST_ROUTE_SELF_CHECK_PATH,
  hostRouteSelfCheckEntrySchema,
  hostRouteSelfCheckViewSchema,
  hostRoutesViewSchema,
  type HostRouteSelfCheckEntry,
} from "../../src/client-protocol/host-routes.js";
import { timeoutSignal } from "./abort-signals.js";
import { parseDesktopHostTlsConflict, routeSelfCheckConflictMessage } from "./route-self-check.js";
import { networkCanonical } from "../../src/client-protocol/private-network.js";
import {
  networkCandidateMetaSchema,
  selectPrimaryPairingRoute,
  windowsFirewallStatusSchema,
  type NetworkCandidateMeta,
  type WindowsFirewallStatus,
} from "../../src/client-protocol/network-candidates.js";
import { routesSchema } from "../../src/client-protocol/routes.js";
import { loadPreferredPairingAddress, savePreferredPairingAddress } from "./network-address-label.js";
import { t } from "./i18n.js";

export type DesktopHostAccessReady = (
  route: Route,
  unavailableRouteCount?: number,
  allRoutes?: Route[],
  candidates?: NetworkCandidateMeta[],
  windowsFirewall?: WindowsFirewallStatus,
  routeConflicts?: HostRouteSelfCheckEntry[],
) => void;

/** Shared explicit listener preparation for invitations and connection settings. */
export function useDesktopHostAccess({
  hubKey,
  connection,
  purpose,
  disabled = false,
  busyChange,
  onReady,
}: {
  hubKey: string;
  connection?: HubConnection;
  purpose: "pairing" | "network" | "connection";
  disabled?: boolean;
  busyChange?: (busy: boolean) => void;
  onReady?: DesktopHostAccessReady;
}) {
  const [method, setMethod] = useState<"network" | "tailscale">("network");
  const [routes, setRoutes] = useState<Route[]>([]), [selected, setSelected] = useState(-1);
  const [candidates, setCandidates] = useState<NetworkCandidateMeta[]>([]);
  const [windowsFirewall, setWindowsFirewall] = useState<WindowsFirewallStatus>();
  const [routeConflicts, setRouteConflicts] = useState<HostRouteSelfCheckEntry[]>([]);
  const [unavailableRouteCount, setUnavailableRouteCount] = useState(0);
  const [publishedRoute, setPublishedRoute] = useState("");
  const [publishingRoute, setPublishingRoute] = useState(false);
  // True only after this route's publication was rejected and will not continue
  // by itself. The 20-second waiting notice is not a failure: publication can
  // still succeed afterwards and hand the invitation to the parent view.
  const [publicationFailed, setPublicationFailed] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  // Publish only after the owner explicitly opens LAN/Tailscale access.
  // Wait for the restarted local Hub before signing its shareable routes.
  useEffect(() => {
    setPublishingRoute(false); setPublicationFailed(false);
    if (!connection || !routes[selected]) return;
    let disposed = false, publishing = false, published = false, failed = false;
    const timeout = setTimeout(() => { if (!disposed && !published) { setError(t("网络线路仍在同步，完成后会自动更新，请稍候。")); } }, 20000);
    const publish = () => {
      if (disposed || publishing || published || failed || connection.state.status !== "online") return;
      // Pairing remains available on older hosts without network sync. The
      // listener is ready; there is no directory publication to wait for.
      if (purpose !== "network" && connection.state.networkAvailable === false) {
        published = true; clearTimeout(timeout); setPublishedRoute(routes[selected]!.url); setError(""); return;
      }
      if (!connection.state.networkAvailable) return;
      publishing = true; setPublishingRoute(true);
      void (async () => {
        const view = await connection.refreshNetwork();
        if (disposed) return false;
        if (!view) throw new Error("network_view_unavailable");
        const selectedRoute = routes[selected]!;
        const merged = mergeNetworkInviteRoute(view.host.routes, selectedRoute);
        const selectedInShared = merged.some(route => route.url === selectedRoute.url && route.certificateAuthority === selectedRoute.certificateAuthority);
        if (!selectedInShared && !connection.state.hostRoutesAvailable) throw new Error("network_route_preserved");
        const sharedChanged = networkCanonical(merged) !== networkCanonical(view.host.routes);
        if (sharedChanged) {
          await connection.networkCommand({ operation: "routes", routes: merged });
          if (disposed) return false;
        }
        if (!selectedInShared) {
          // Keep the existing signed direct route (LAN when preparing Tailscale,
          // or Tailscale when preparing LAN) without rewriting the signed
          // directory. Record a managed LAN choice via select-lan when supported;
          // for Tailscale or older hosts, read `/api/network/host-routes` to
          // verify the prepared endpoint is published for owner devices.
          const selectManagedLan = selectedRoute.name === "Direct" && !!connection.state.hostLanSelectionAvailable;
          const own = hostRoutesViewSchema.parse(await (selectManagedLan
            ? connection.http(HOST_LAN_SELECTION_PATH, { method: "POST", body: JSON.stringify({ route: selectedRoute }) })
            : connection.http(HOST_ROUTES_PATH)));
          if (own.hostPublicKey !== hubKey || !own.routes.some(entry => entry.route.url === selectedRoute.url
            && entry.route.certificateAuthority === selectedRoute.certificateAuthority)) throw new Error("host_route_not_published");
        }
        return !disposed;
      })().then(ok => { if (ok) { clearTimeout(timeout); published = true; if (!disposed) { setPublishedRoute(routes[selected]!.url); setError(""); } } }).catch(cause => { clearTimeout(timeout); failed = true; if (!disposed) setPublicationFailed(true); if (!disposed) setError(cause instanceof Error && cause.message.includes("managed_lan_route_unavailable") ? t("所选地址已变化或尚未就绪，请重新准备线路并选择地址。") : cause instanceof Error && cause.message === "network_route_preserved" ? purpose === "connection" ? t("本机入口已准备，原有的全网共享线路已保留。自动同步局域网与 Tailscale 多条线路需要先更新本机主机。") : t("连接码已生成。自动同步局域网与 Tailscale 多条线路需要先更新本机主机。") : purpose === "connection" ? t("本机入口已准备，但地址尚未同步。请重试；已配对设备的授权不会改变。") : cause instanceof Error && cause.message === "host_route_not_published" ? t("连接码已生成，但此地址尚未自动共享。请在其他设备扫码添加这条线路。") : t("连接码已生成，但网络线路尚未同步。请刷新连接码重试。")); }).finally(() => { publishing = false; if (!disposed) setPublishingRoute(false); });
    };
    const stop = connection.subscribe(publish); publish();
    return () => { disposed = true; clearTimeout(timeout); stop(); };
  }, [connection, routes, selected, purpose, hubKey]);

  const announced = useRef("");
  useEffect(() => {
    const route = routes[selected];
    if (purpose === "pairing" && route && publishedRoute === route.url && announced.current !== route.url) {
      announced.current = route.url;
      onReady?.(route, unavailableRouteCount, routes, candidates, windowsFirewall, routeConflicts);
    }
  }, [purpose, routes, candidates, windowsFirewall, routeConflicts, selected, publishedRoute, unavailableRouteCount, onReady]);

  const operationBusy = busy || publishingRoute || !!routes[selected] && publishedRoute !== routes[selected]!.url && !error && !!connection;
  useEffect(() => { busyChange?.(operationBusy); return () => busyChange?.(false); }, [operationBusy, busyChange]);

  const operation = useRef(0), preparing = useRef(false);
  useEffect(() => {
    setRoutes([]); setCandidates([]); setWindowsFirewall(undefined); setRouteConflicts([]);
    setSelected(-1); setUnavailableRouteCount(0); setError(""); setPublicationFailed(false); setBusy(false);
    preparing.current = false;
    return () => { ++operation.current; };
  }, [hubKey]);

  async function prepare() {
    if (preparing.current || operationBusy || disabled) return;
    preparing.current = true; const current = ++operation.current;
    setBusy(true); setError(""); setPublicationFailed(false); setRoutes([]); setCandidates([]); setWindowsFirewall(undefined); setRouteConflicts([]);
    setSelected(-1); setUnavailableRouteCount(0); setPublishedRoute("");
    try {
      const local = await invoke<{ running: boolean; publicKey?: string }>("desktop_host", { action: "status" });
      if (current !== operation.current) return;
      if (!local.running || local.publicKey !== hubKey) throw new Error("not_local_host");
      const result = await invoke<{
        running: boolean;
        publicKey: string;
        routes: Route[];
        candidates?: unknown[];
        windowsFirewall?: unknown;
        unavailableRouteCount?: number;
        routeConflicts?: unknown[];
      }>("desktop_host", { action: method });
      if (current !== operation.current) return;
      if (!result.running || result.publicKey !== hubKey || !result.routes.length) throw new Error("invalid_host");
      const readyRoutes = result.routes.map((route) => routesSchema.parse([route])[0]!);
      const parsedCandidates = Array.isArray(result.candidates)
        ? result.candidates
          .map(item => networkCandidateMetaSchema.safeParse(item))
          .filter(item => item.success)
          .map(item => item.data)
        : [];
      const parsedFirewall = result.windowsFirewall !== undefined
        ? windowsFirewallStatusSchema.safeParse(result.windowsFirewall)
        : undefined;
      const parsedConflicts = Array.isArray(result.routeConflicts)
        ? result.routeConflicts.flatMap(item => {
          const parsed = hostRouteSelfCheckEntrySchema.safeParse(item);
          return parsed.success && parsed.data.conflict ? [parsed.data] : [];
        })
        : [];
      setRoutes(readyRoutes);
      setCandidates(parsedCandidates);
      setWindowsFirewall(parsedFirewall?.success ? parsedFirewall.data : undefined);
      setRouteConflicts(parsedConflicts);
      const omitted = Number.isSafeInteger(result.unavailableRouteCount) && result.unavailableRouteCount! > 0 ? result.unavailableRouteCount! : 0;
      setUnavailableRouteCount(omitted);

      if (method === "tailscale") {
        setSelected(0);
      } else if (parsedCandidates.length === 0 && (readyRoutes.length > 1 || omitted > 0)) {
        // Older host runtime without adapter classification/ranking metadata:
        // OS enumeration order does not identify the phone's network. Opening
        // LAN access is not consent to publish an arbitrary first interface.
        setSelected(-1);
      } else {
        const remembered = loadPreferredPairingAddress(hubKey);
        const primary = selectPrimaryPairingRoute(readyRoutes, parsedCandidates, remembered);
        setSelected(primary ? readyRoutes.indexOf(primary) : -1);
      }
    } catch (cause) {
      if (current !== operation.current) return;
      if (cause instanceof Error && ["not_local_host", "invalid_host"].includes(cause.message)) {
        setError(t("请先启动当前电脑上的主机，并确认正在为这台主机添加设备。"));
        return;
      }
      let conflictEntry: { reason: HostRouteSelfCheckEntry["reason"]; port?: number } | undefined;
      const parsedReason = parseDesktopHostTlsConflict(cause);
      if (parsedReason) conflictEntry = { reason: parsedReason };
      // Also query the Host's bounded self-check when available so we recover
      // the exact port number (and still classify conflicts through older native shells).
      if (connection?.state.status === "online" && connection.state.hostRouteSelfCheckAvailable) {
        try {
          const check = hostRouteSelfCheckViewSchema.parse(await connection.http(HOST_ROUTE_SELF_CHECK_PATH, { signal: timeoutSignal(4000) }));
          if (current !== operation.current) return;
          if (check.hostPublicKey === hubKey) {
            const expectedName = method === "tailscale" ? "Tailscale" : "Direct";
            const matched = check.results.find(item => item.conflict && item.name === expectedName);
            if (matched) conflictEntry = matched;
          }
        } catch { /* fallback to native reason or generic message */ }
      }
      if (conflictEntry) {
        setError(routeSelfCheckConflictMessage(conflictEntry));
      } else {
        setError(method === "tailscale"
          ? t("未能建立 Tailscale 连接。请确认电脑已安装并连接 Tailscale，然后重试。")
          : t("未能建立局域网连接。请确认电脑已连接 Wi-Fi 或有线网络，然后重试。"));
      }
    } finally { if (current === operation.current) { preparing.current = false; setBusy(false); } }
  }

  function chooseMethod(value: "network" | "tailscale") {
    if (operationBusy || disabled || value === method) return;
    setMethod(value); setPublicationFailed(false); setRoutes([]); setCandidates([]); setWindowsFirewall(undefined); setRouteConflicts([]);
    setSelected(-1); setUnavailableRouteCount(0); setPublishedRoute(""); setError("");
  }

  function chooseRoute(index: number) {
    if (busy || publishingRoute || disabled || !Number.isInteger(index) || !routes[index] || index === selected) return;
    setError(""); setPublicationFailed(false); setSelected(index); setPublishedRoute("");
    savePreferredPairingAddress(hubKey, routes[index]!.url);
  }

  return {
    method,
    chooseMethod,
    routes,
    candidates,
    windowsFirewall,
    routeConflicts,
    selected,
    setSelected: chooseRoute,
    unavailableRouteCount,
    publishedRoute,
    publicationFailed,
    busy,
    publishingRoute,
    operationBusy,
    error,
    prepare,
  };
}
