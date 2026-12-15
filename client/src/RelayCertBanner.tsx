import { ChevronDown, ShieldAlert, X } from "lucide-react";
import type { RelayCertAlert } from "../../src/client-protocol/relay-cert-alerts.js";
import { t } from "./i18n.js";
import { relayCertAlertMessage, relayCertAlertTone } from "./relay-cert-alert-text.js";

function summary(status: RelayCertAlert["status"]): string {
  switch (status) {
    case "expiring": return t("中转证书即将过期");
    case "imminent": return t("紧急 · 中转证书即将过期");
    case "expired": return t("中转证书已过期");
    case "identity_mismatch": return t("中转主机身份不符");
    case "unreachable": return t("中转线路无法连接");
  }
}

export function RelayCertBanner({ alert, onCheck, onDismiss }: {
  alert: RelayCertAlert;
  onCheck: () => void;
  onDismiss: () => void;
}) {
  return <div role="alert" className={`relay-cert-banner is-${relayCertAlertTone(alert.status)}`} data-relay-cert-status={alert.status}>
    <details>
      <summary>
        <ShieldAlert size={16} aria-hidden="true"/>
        <span className="relay-cert-summary">{summary(alert.status)} · {alert.hostName} · {alert.label || alert.routeName}</span>
        <ChevronDown size={16} aria-hidden="true"/>
      </summary>
      <div className="relay-cert-banner-text">{relayCertAlertMessage(alert)}</div>
      <button type="button" className="text-button" onClick={onCheck}>{t("检查连接状态与线路")}</button>
    </details>
    <button type="button" className="icon-button relay-cert-dismiss" aria-label={t("关闭提示")} title={t("关闭提示")} onClick={onDismiss}>
      <X size={16} aria-hidden="true"/>
    </button>
  </div>;
}
