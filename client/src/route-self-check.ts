import type { HostRouteSelfCheckEntry, HostRouteSelfCheckReason } from "../../src/client-protocol/host-routes.js";
import { t } from "./i18n.js";

/** Extract a structured TLS route-conflict reason from a desktop_host error
 * string or thrown Error (both Rust bridge reason tokens and JS codes). */
export function parseDesktopHostTlsConflict(cause: unknown): HostRouteSelfCheckReason | undefined {
  const raw = typeof cause === "string" ? cause : cause instanceof Error ? cause.message : "";
  if (!raw) return undefined;
  if (raw.includes("tailscale_serve_conflict")) return "tailscale_serve_conflict";
  if (raw.includes("tls_foreign_cert")) return "foreign_certificate";
  if (raw.includes("tls_ca_mismatch")) return "host_ca_mismatch";
  if (raw.includes("tls_wrong_host")) return "wrong_host_identity";
  if (raw.includes("tls_unexpected_service")) return "unexpected_service";
  if (raw.includes("tls_cert_invalid")) return "certificate_san_mismatch";
  return undefined;
}

/** Actionable UI warning when the Host pre-QR TLS self-check catches another
 * certificate or service answering on the advertised IP:port. */
export function routeSelfCheckConflictMessage(
  entry: Pick<HostRouteSelfCheckEntry, "reason"> & { port?: number },
): string {
  const port = entry.port;
  switch (entry.reason) {
    case "tailscale_serve_conflict":
      return port !== undefined
        ? t("检测到 Tailscale 端口 {0} 当前由 Tailscale Serve（或 Tailscale HTTPS）返回了 *.ts.net 证书，与主机私有 TLS 证书不匹配，暂不显示该二维码。请先停用端口 {0} 上的 Tailscale Serve，或把它改到其他端口，然后重试；也可以在「设置其他连接方式」中改用局域网或 VPS 中转。", port)
        : t("检测到该 Tailscale 端口当前由 Tailscale Serve（或 Tailscale HTTPS）返回了 *.ts.net 证书，与主机私有 TLS 证书不匹配。请先停用或调整 Tailscale Serve 的端口（避免与 TaroBird 主机端口冲突），然后重试。");
    case "host_ca_mismatch":
      return port !== undefined
        ? t("检测到端口 {0} 当前提供的 TaroBird TLS 证书与该线路记录的私有 CA 不匹配（可能是主机证书已变化，或另一个主机实例占用了端口 {0}），暂不显示该二维码。请确认无重复主机实例，并在主机重新准备线路后再试。", port)
        : t("检测到主机端口当前提供的 TaroBird TLS 证书与本机私有 CA 不匹配（可能是主机证书已变化，或另一个主机实例占用了同一端口）。请确认无重复主机实例并重启主机后重试。");
    case "certificate_san_mismatch":
    case "certificate_expired":
      return port !== undefined
        ? t("检测到端口 {0} 当前提供的 TLS 证书已过期或未覆盖该连接地址，暂不显示该二维码。请重新准备线路以刷新证书后再试。", port)
        : t("检测到主机端口当前提供的 TLS 证书已过期或未覆盖该连接地址。请重启主机或重新准备线路后再试。");
    case "wrong_host_identity":
      return port !== undefined
        ? t("检测到端口 {0} 当前响应的是另一台 TaroBird 主机，与当前主机身份不匹配，暂不显示该二维码。请停止占用端口 {0} 的其他主机实例后重试。", port)
        : t("检测到主机端口当前响应的是另一台 TaroBird 主机，与当前主机身份不匹配。请停止占用同一端口的其他主机实例后重试。");
    case "unexpected_service":
      return port !== undefined
        ? t("检测到端口 {0} 当前由其他非 TaroBird 服务占用，暂不显示该二维码。请停止或调整占用端口 {0} 的服务，再重新检查或切换其他连接方式。", port)
        : t("检测到主机端口当前由其他非 TaroBird 服务占用。请停止或调整冲突服务的端口后重试。");
    default:
      return port !== undefined
        ? t("检测到端口 {0} 当前由其他服务（例如 Tailscale Serve、反向代理或其他 HTTPS 服务）返回了不同的 TLS 证书，与主机私有证书不匹配，暂不显示该二维码。请停止或修改冲突服务的端口 {0}，再重新检查或切换其他连接方式。", port)
        : t("检测到主机端口当前由其他服务（例如 Tailscale Serve、反向代理或其他 HTTPS 服务）返回了不同的 TLS 证书，与主机私有证书不匹配。请排查并调整冲突服务的端口后重试。");
  }
}

/** Non-blocking caution when the local self-check timed out, was unreachable,
 * or hit connection refused without observing a certificate conflict. */
export function routeSelfCheckCautionMessage(
  entry: Pick<HostRouteSelfCheckEntry, "reason" | "port">,
): string | undefined {
  if (entry.reason === "connection_refused") {
    return t("主机本机检测端口 {0} 暂未监听，手机可能暂时无法通过此地址连接。请检查网络状态或点击下方「设置其他连接方式」重新准备线路。", entry.port);
  }
  if (entry.reason === "timeout" || entry.reason === "unreachable") {
    return t("未能在主机本机完成端口 {0} 的 TLS 证书自检（连接超时或暂不可达），已保留二维码。若手机扫码提示证书不匹配，请检查端口 {0} 是否被 Tailscale Serve 或其他服务占用。", entry.port);
  }
  return undefined;
}
