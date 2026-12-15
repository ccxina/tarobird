import { formatRelayCertExpiryLocal, type RelayCertAlert } from "../../src/client-protocol/relay-cert-alerts.js";
import { getLocale, t } from "./i18n.js";

function intlLocaleFor(uiLocale: string): string {
  if (uiLocale === "en") return "en-US";
  if (uiLocale === "ja") return "ja-JP";
  return "zh-CN";
}

export function relayCertAlertTone(status: RelayCertAlert["status"]): "warn" | "danger" {
  return status === "imminent" || status === "expired" || status === "identity_mismatch" ? "danger" : "warn";
}

/** Localized alert copy showing affected host, route, expiry in the user's
 * local time, and actionable next step. Clearly distinguishes an unreachable
 * route from a confirmed expiring or expired certificate. */
export function relayCertAlertMessage(alert: RelayCertAlert, locale = getLocale()): string {
  const route = alert.label || alert.routeName;
  const expiry = alert.expiresAt ? formatRelayCertExpiryLocal(alert.expiresAt, intlLocaleFor(locale)) : undefined;
  switch (alert.status) {
    case "expiring":
      return expiry
        ? t("主机「{0}」的公共中转（{1}）证书将于 {2} 过期，请检查续期与中转实际下发的证书。", alert.hostName, route, expiry)
        : t("主机「{0}」的公共中转（{1}）证书临近过期，请检查续期与中转实际下发的证书。", alert.hostName, route);
    case "imminent":
      return expiry
        ? t("紧急：主机「{0}」的公共中转（{1}）证书即将于 {2} 过期，请立即检查续期与中转实际下发的证书。", alert.hostName, route, expiry)
        : t("紧急：主机「{0}」的公共中转（{1}）证书即将过期，请立即检查续期与中转实际下发的证书。", alert.hostName, route);
    case "expired":
      return expiry
        ? t("主机「{0}」的公共中转（{1}）证书已于 {2} 过期，请检查续期与中转实际下发的证书。", alert.hostName, route, expiry)
        : t("主机「{0}」的公共中转（{1}）证书已过期，请检查续期与中转实际下发的证书。", alert.hostName, route);
    case "identity_mismatch":
      return t("主机「{0}」的公共中转（{1}）返回了非本机身份，请检查中转路由与实际下发的证书。", alert.hostName, route);
    case "unreachable":
      return t("主机「{0}」的公共中转（{1}）当前无法连通（尚未确认证书过期），请检查网络与中转服务。", alert.hostName, route);
  }
}
