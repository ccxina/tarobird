import { writeClipboardText } from "./clipboard-write.js";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Check, CheckCircle2, Copy, Globe, LoaderCircle, Wifi } from "lucide-react";
import { HOST_ROUTES_PATH, hostRoutesViewSchema, type HostRoutesView } from "../../src/client-protocol/host-routes.js";
import { isDirectRoute, type Route } from "../../src/client-protocol/routes.js";
import type { HubConnection } from "./connection.js";
import { HubHttpError } from "./http-error.js";
import { useDesktopHostAccess } from "./useDesktopHostAccess.js";
import { routeSelfCheckConflictMessage } from "./route-self-check.js";
import { WindowsFirewallNotice } from "./WindowsFirewallNotice.js";
import { describeNetworkCandidate } from "./network-address-label.js";
import { t, useLocale } from "./i18n.js";
import "./desktop-host.css";

/** Configure this host's listeners, independently of enrolling a new device. */
export function LocalConnectionSettings({ connection, busyChange }: { connection: HubConnection; busyChange: (busy: boolean) => void }) {
  useLocale();
  const state = useSyncExternalStore(notify => connection.subscribe(notify), () => connection.state);
  const hubKey = connection.identity.hubPublicKey!;
  const allowed = state.status === "online" && state.user?.role === "owner";
  const [switchingShared, setSwitchingShared] = useState(false);
  const [switchNotice, setSwitchNotice] = useState("");
  const [switchError, setSwitchError] = useState("");
  const mounted = useRef(true);
  const activeHubKey = useRef(hubKey);
  activeHubKey.current = hubKey;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const access = useDesktopHostAccess({ hubKey, connection, purpose: "connection", disabled: !allowed || switchingShared });
  const busy = access.operationBusy || switchingShared;
  useEffect(() => { busyChange(busy); return () => busyChange(false); }, [busy, busyChange]);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; view?: HostRoutesView; failed?: boolean; checkedAt?: number }>();
  const [copy, setCopy] = useState<{ key: string; url: string; failed?: boolean }>();
  const canRead = allowed && state.hostRoutesAvailable;
  useEffect(() => { setSwitchNotice(""); setSwitchError(""); }, [hubKey]);
  useEffect(() => {
    setResult(undefined);
    setCopy(undefined);
    if (!canRead || busy) return;
    const controller = new AbortController();
    let active = true;
    const timer = setTimeout(() => { if (active) { active = false; controller.abort(); setResult({ key: hubKey, failed: true }); } }, 8000);
    void connection.http(HOST_ROUTES_PATH, { signal: controller.signal }).then(raw => {
      const view = hostRoutesViewSchema.parse(raw);
      if (view.hostPublicKey !== hubKey) throw new Error("host_identity_mismatch");
      if (active) setResult({ key: hubKey, view, checkedAt: Date.now() });
    }).catch(() => { if (active) setResult({ key: hubKey, failed: true }); })
      .finally(() => { active = false; clearTimeout(timer); });
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [connection, hubKey, canRead, attempt, busy, access.publishedRoute]);
  const view = canRead && result?.key === hubKey ? result.view : undefined;
  const failed = canRead && result?.key === hubKey && result.failed;
  const reading = canRead && !result && !busy;
  const mode = access.method === "tailscale" ? "tailscale" : "lan";
  const listening = view?.local[mode].listening;
  const needsSelection = mode === "lan" && !!view?.notices.includes("lan_selection_required");
  const replacementPending = !!view?.notices.includes("replacement_pending");
  const selectionNeedsUpdate = needsSelection && !state.hostLanSelectionAvailable && !!view?.routes.some(entry => entry.source === "shared" && entry.route.name === "Tailscale");
  const addresses = view?.routes.filter(({ route }) => route.name === (mode === "tailscale" ? "Tailscale" : "Direct")) ?? [];
  const sharedDirect = view?.routes.find(entry => entry.source === "shared" && isDirectRoute(entry.route))?.route;
  const managedTarget = addresses.find(entry => entry.source === "managed")?.route;
  const otherSharedDirect = !!sharedDirect && !!managedTarget && sharedDirect.name !== managedTarget.name;
  const copyAddress = async (url: string) => {
    try { await writeClipboardText(url); setCopy({ key: hubKey, url }); }
    catch { setCopy({ key: hubKey, url, failed: true }); }
  };
  const status = (value: "lan" | "tailscale") => !allowed ? t("暂时无法读取")
    : busy ? t("正在更新…") : failed ? t("状态读取失败")
    : !view ? canRead ? t("正在读取…") : t("状态不可用")
    : value === "lan" && view.notices.includes("lan_selection_required") ? t("待选择连接地址")
    : !view.local[value].enabled ? t("未开启") : view.local[value].listening ? t("本机已就绪") : t("等待网络连接");
  const refresh = () => { setSwitchNotice(""); setSwitchError(""); setAttempt(value => value + 1); };
  const switchSharedDirect = async (target: Route) => {
    if (busy || !allowed || !state.networkAvailable || !state.hostSharedDirectAvailable) return;
    const targetHubKey = hubKey;
    const targetMode: "lan" | "tailscale" = target.name === "Tailscale" ? "tailscale" : "lan";
    const announceSwitched = (syncState: "standalone" | "current" | "waiting" | "removed") => {
      if (syncState === "waiting") {
        setSwitchNotice(target.name === "Tailscale"
          ? t("本机已将首选共享直连线路保存为 Tailscale（备用中转保持不变），正在等待协调主机同步给其他网络成员。")
          : t("本机已将首选共享直连线路保存为局域网（备用中转保持不变），正在等待协调主机同步给其他网络成员。"));
      } else {
        setSwitchNotice(target.name === "Tailscale"
          ? t("已将向网络共享的直连线路切换为 Tailscale，备用中转保持不变。")
          : t("已将向网络共享的直连线路切换为局域网，备用中转保持不变。"));
      }
    };
    setSwitchingShared(true); setSwitchNotice(""); setSwitchError("");
    let submitted = false;
    try {
      const latestHostRoutes = hostRoutesViewSchema.parse(await connection.http(HOST_ROUTES_PATH));
      if (!mounted.current || activeHubKey.current !== targetHubKey) return;
      const alreadySharedInHostView = latestHostRoutes.routes.some(entry =>
        entry.source === "shared"
        && entry.route.name === target.name
        && entry.route.url === target.url
        && entry.route.certificateAuthority === target.certificateAuthority,
      );
      if (
        latestHostRoutes.hostPublicKey !== targetHubKey
        || latestHostRoutes.notices.includes("replacement_pending")
        || !latestHostRoutes.local[targetMode].listening
        || (!alreadySharedInHostView && !latestHostRoutes.routes.some(entry =>
          entry.source === "managed"
          && entry.route.name === target.name
          && entry.route.url === target.url
          && entry.route.certificateAuthority === target.certificateAuthority,
        ))
      ) {
        throw new Error("managed_direct_route_unavailable");
      }
      const fresh = await connection.refreshNetwork();
      if (!mounted.current || activeHubKey.current !== targetHubKey) return;
      if (!fresh || fresh.host.publicKey !== targetHubKey) throw new Error("network_view_unavailable");
      submitted = true;
      const result = await connection.networkCommand({
        operation: "share-direct",
        networkId: fresh.membership?.manifest.id ?? "",
        route: target,
      });
      if (!mounted.current || activeHubKey.current !== targetHubKey) return;
      announceSwitched(result?.view.sync ?? fresh.sync);
      setAttempt(value => value + 1);
    } catch (cause) {
      if (!mounted.current || activeHubKey.current !== targetHubKey) return;
      const message = cause instanceof Error ? cause.message : "";
      const definitePreCommitCodes = new Set([
        "network_identity_mismatch",
        "network_noncanonical",
        "device_action_invalid",
        "device_action_expired",
        "device_action_replayed",
        "device_action_mismatch",
        "invalid_json",
        "invalid_request",
      ]);
      const definitePreCommitRejection = !submitted
        || (cause instanceof HubHttpError && definitePreCommitCodes.has(cause.code));
      if (message.includes("managed_direct_route_unavailable")) {
        setSwitchError(t("本机连接地址已变化或尚未就绪，已刷新最新状态，请核对后再切换。"));
        setAttempt(value => value + 1);
      } else if (message.includes("network_routes_changed")) {
        setSwitchError(t("网络线路已被其他设备更新，已刷新最新状态，请核对后再切换。"));
        setAttempt(value => value + 1);
      } else if (definitePreCommitRejection) {
        setSwitchError(t("未能切换向网络共享的直连线路，请重试；原线路保持不变。"));
      } else {
        // The signed share-direct command was already submitted and the outcome is
        // indeterminate (e.g. lost ack, 502 with delayed forwarding, or post-commit
        // 401/403 recheck). Reconcile before reporting, and never assert the old
        // route stayed unchanged on an indeterminate read.
        const reconciled = await connection.refreshNetwork().catch(() => undefined);
        if (!mounted.current || activeHubKey.current !== targetHubKey) return;
        if (reconciled && reconciled.host.publicKey === targetHubKey) {
          const applied = reconciled.host.routes.some(route =>
            route.name === target.name
            && route.url === target.url
            && route.certificateAuthority === target.certificateAuthority,
          );
          if (applied) {
            announceSwitched(reconciled.sync);
          } else {
            setSwitchError(t("未收到完整确认，当前读到的共享直连线路尚未切换（延迟送达的请求仍可能生效）。请稍后点击「刷新状态」再次核对，勿盲目重复提交。"));
          }
          setAttempt(value => value + 1);
        } else {
          setSwitchError(t("未收到完整确认，暂无法确认共享直连线路是否已切换。请点击「刷新状态」核对最新线路，勿盲目重复提交。"));
        }
      }
    } finally {
      if (mounted.current) setSwitchingShared(false);
    }
  };
  return <section className="local-connection-settings">
    <p className="local-access-lede">{t("已配对设备会通过已保存的可用线路自动重连，无需再次配对。")}</p>
    <div className="local-access-choices" role="group" aria-label={t("本机连接方式")}>
      {(["network", "tailscale"] as const).map(method => <button type="button" key={method} aria-pressed={access.method === method} disabled={busy || !allowed} onClick={() => { setSwitchNotice(""); setSwitchError(""); access.chooseMethod(method); }}>
        {method === "network" ? <Wifi size={20}/> : <Globe size={20}/>}<span><strong>{method === "network" ? t("局域网") : "Tailscale"}</strong><small>{status(method === "network" ? "lan" : "tailscale")}</small></span>
      </button>)}
    </div>
    <div className="local-access-body">
      <p>{access.method === "tailscale" ? t("外出也能连接。各设备需连接同一个 Tailscale 网络，并允许相互访问。") : t("适合同一 Wi-Fi 或有线局域网内的设备。")}</p>
      {listening && !needsSelection && <p className="local-access-ready"><CheckCircle2 size={16}/>{t("本机入口已就绪")}</p>}
      {needsSelection && !selectionNeedsUpdate && <p role="status">{t("局域网已开启，请选择与另一台设备在同一网络的地址后继续。")}</p>}
      {view && <div className="local-access-addresses">
        <strong>{mode === "tailscale" ? t("主机的 Tailscale 连接地址") : t("主机的局域网连接地址")}</strong>
        {!listening && addresses.length > 0 && <p className="muted">{t("入口当前未就绪，以下为已保存的地址。")}</p>}
        {view.notices.includes("replacement_pending") && addresses.length > 0 && <p className="muted">{t("主机地址正在更新，以下地址可能尚未生效。")}</p>}
        {addresses.map(({ route }, index) => <div className="local-access-address" key={route.url}>
          <code aria-label={t("连接地址 {0}", index + 1)}>{route.url}</code>
          <button type="button" aria-label={t("复制主机地址 {0}", index + 1)} onClick={() => void copyAddress(route.url)}>
            {copy?.key === hubKey && copy.url === route.url && !copy.failed ? <Check size={16}/> : <Copy size={16}/>}
            {copy?.key === hubKey && copy.url === route.url && !copy.failed ? t("已复制") : t("复制")}
          </button>
        </div>)}
        {!addresses.length && <p className="muted">{t("当前没有此方式的连接地址。")}</p>}
        {addresses.length > 0 && <p className="muted">{mode === "tailscale" ? t("手机或平板请勿仅复制此地址手动填入「编辑线路」：私有 IP 地址不携带主机 TLS 证书。支持线路同步的主机上仅所有者设备可通过局域网自动同步；普通成员设备或旧主机请在「添加设备」切换到「Tailscale」生成二维码供手机扫描更新。") : t("手机或平板请勿仅复制此地址手动填入「编辑线路」：私有 IP 地址不携带主机 TLS 证书。请在「添加设备」生成二维码供手机扫描更新。")}</p>}
        {copy?.key === hubKey && copy.failed && addresses.some(({ route }) => route.url === copy.url) && <p role="alert">{t("复制失败，请选择地址手动复制。")}</p>}
      </div>}
      {otherSharedDirect && listening && !needsSelection && !replacementPending && managedTarget && <div className="local-access-shared">
        <p className="muted">{mode === "tailscale"
          ? t("其他网络主机当前通过局域网访问本机；Tailscale 线路已就绪，可供本机配对码和已配对设备使用。")
          : t("其他网络主机当前通过 Tailscale 访问本机；局域网线路已就绪，可供本机配对码和已配对设备使用。")}</p>
        {allowed && state.networkAvailable && (state.hostSharedDirectAvailable ? <button type="button" disabled={busy} onClick={() => void switchSharedDirect(managedTarget)}>
          {switchingShared && <LoaderCircle className="spin" size={16}/>}
          {mode === "tailscale" ? t("改为向网络共享 Tailscale 线路") : t("改为向网络共享局域网线路")}
        </button> : <p className="muted">{t("如需将全网共享的直连线路切换为此线路，请先更新本机主机，或在「同步主机地址」中核对后确认。")}</p>)}
      </div>}
      {switchNotice && <p className="settings-note" role="status">{switchNotice}</p>}
      {switchError && <p className="error-text" role="alert">{switchError}</p>}
      {!allowed ? <p role="status">{state.status !== "online" ? t("请等待主机重新连接后再设置。") : t("仅主机管理者可设置连接方式。")}</p>
        : reading ? <p role="status"><LoaderCircle className="spin" size={16}/>{t("正在读取入口状态…")}</p>
        : selectionNeedsUpdate ? <p role="status">{t("此主机暂不支持同时保存局域网选择与 Tailscale。请更新主机；也可在「添加设备」中生成局域网连接码手动配对。")}</p>
        : failed ? <><p role="alert">{t("未能读取本机入口状态，请重试。")}</p><button type="button" onClick={refresh}>{t("重新读取")}</button></>
        : <>
          {!listening && <p className="muted local-access-restart">{t("首次开启或更新地址可能短暂重启主机，请先完成正在执行的任务。")}</p>}
          {listening && !access.error && !needsSelection ? <button type="button" disabled={busy} onClick={refresh}>{t("刷新状态")}</button> : <button type="button" className="primary" disabled={busy} onClick={() => void access.prepare()}>
            {access.operationBusy && <LoaderCircle className="spin" size={16}/>}{access.operationBusy ? t("正在准备连接…") : needsSelection ? t("选择连接地址") : access.error || view?.local[mode].enabled ? t("重新准备线路") : access.method === "tailscale" ? t("开启 Tailscale 访问") : t("开启局域网访问")}
          </button>}
          {!listening && view?.local[mode].enabled && !busy && <button type="button" onClick={refresh}>{t("刷新状态")}</button>}
        </>}
      {view && result?.checkedAt && <p className="local-access-refreshed" role="status">{t("状态已刷新 · {0}", new Date(result.checkedAt).toLocaleTimeString())}<small>{t("本机入口状态，不代表其他设备已连接。")}</small></p>}
      {access.routeConflicts.map(conflict => <p key={conflict.url} className="settings-warning" role="alert">{routeSelfCheckConflictMessage(conflict)}</p>)}
      {access.error && <p className="error-text" role="alert">{access.error}</p>}
      {access.unavailableRouteCount > 0 && <p className="settings-note" role="status">{t("{0} 个地址暂未就绪，已显示可用地址。", access.unavailableRouteCount)}</p>}
      {access.routes.length > 0 && access.selected < 0 && <p className="settings-note" role="status">{access.candidates.length > 0 ? t("仅检测到虚拟网桥或代理地址，请手动选择与另一台设备在同一网络的地址。") : t("检测到多个地址，请选择与另一台设备在同一网络的地址。")}</p>}
      {access.routes.length > 0 && (access.routes.length > 1 || access.selected < 0) && (() => {
        const candidateByUrl = new Map(access.candidates.map(item => [item.url, item]));
        const recommendedUrl = access.candidates.find(item => !item.demoted && !item.virtualBridge)?.url;
        return <label className="pairing-adapter-select">{t("选择连接地址")}<select value={access.selected} disabled={busy || !allowed} onChange={event => access.setSelected(Number(event.target.value))}>{access.selected < 0 && <option value={-1} disabled>{t("请选择连接地址")}</option>}{access.routes.map((route, index) => <option key={route.url} value={index}>{describeNetworkCandidate(route, candidateByUrl.get(route.url), { recommended: access.routes.length > 1 && route.url === recommendedUrl })}</option>)}</select></label>;
      })()}
      {mode === "lan" && <WindowsFirewallNotice status={access.windowsFirewall}/>}
    </div>
    <details className="settings-help local-access-help"><summary>{t("连接说明与排查")}</summary>
      <p>{t("开启后，保持在线的已配对管理设备会自动同步新地址。首次加入 TaroBird 的设备仍需在「添加设备」中扫码并确认。")}</p>
      <p>{t("若旧线路已全部失效，或此设备没有管理权限，可在「连接状态与线路」中扫描二维码更新地址，保留原来的配对关系。")}</p>
      <p>{t("「本机已就绪」只表示这台主机的入口正常；其他设备仍需联网，Tailscale 也需保持连接。")}</p>
      <p>{t("首次开启或更新地址可能短暂重启主机，请先完成正在执行的任务。")}</p>
      {allowed && view && !selectionNeedsUpdate && !busy && <button type="button" onClick={() => void access.prepare()}>{t("重新准备线路")}</button>}
    </details>
  </section>;
}
