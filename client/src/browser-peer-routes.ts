import type { Route } from "../../src/client-protocol/routes.js";
import { t } from "./i18n.js";
import { classifyRouteTransportFailure } from "./route-diagnostics.js";

export function browserPeerRetryDelay(failures: number): number {
  return Math.min(300_000, 30_000 * 2 ** Math.min(failures - 1, 4));
}

export function isCrossOriginBrowserRoute(route: Route): boolean {
  const origin = globalThis.location?.origin;
  return !!origin && origin !== "null" && new URL(route.url).origin !== origin;
}

/** Fetch can hide CORS, TLS and ordinary network failures behind the same
 * TypeError. This identifies an unusable browser route, not a host outage. */
export function isBrowserPeerRouteFailure(route: Route, error: unknown): boolean {
  if (!isCrossOriginBrowserRoute(route) || globalThis.navigator?.onLine === false) return false;
  const reason = classifyRouteTransportFailure(error, route);
  return reason === "tls-untrusted" || (error instanceof TypeError && reason === "unreachable")
    || (error instanceof Error && error.message === "origin_forbidden");
}

export function browserPeerRouteLabel(): string {
  return t("浏览器线路不可用");
}

export function browserPeerRouteGuidance(): string {
  return t("此浏览器无法使用主机线路。请检查当前网页来源是否获准、HTTPS 证书是否受信任，或使用 TaroBird App。");
}
