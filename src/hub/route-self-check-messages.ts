import type { HostRouteSelfCheckEntry } from "../client-protocol/host-routes.js";
import { hostT } from "../locales/index.js";
import type { Locale } from "../runtime/locale.js";

/** Actionable, localized Host-side warning when a pre-QR TLS self-check detects
 * another certificate or service answering on the advertised IP:port. */
export function hostRouteSelfCheckConflictMessage(
  entry: Pick<HostRouteSelfCheckEntry, "reason" | "port">,
  locale?: Locale,
): string {
  switch (entry.reason) {
    case "tailscale_serve_conflict":
      return hostT(
        locale,
        "检测到 Tailscale 端口 {0} 当前返回的是 *.ts.net 证书（通常是 Tailscale Serve 或 Tailscale HTTPS 占用了该端口），与 TaroBird 主机私有证书不匹配，已阻止生成无效二维码。请先停用或调整 Tailscale Serve 的端口，或运行 tarobot pair --tailscale --new-port 改用其他空闲端口。",
        entry.port,
      );
    case "host_ca_mismatch":
      return hostT(
        locale,
        "检测到主机端口 {0} 当前提供的 TaroBird 证书与该线路携带的私有 CA 不匹配（可能是主机证书已重置，或另一台 TaroBird 主机实例占用了该端口），已阻止生成无效二维码。请确认没有重复运行多个主机实例，并在主机重新准备线路（tarobot pair --tailscale 或 --lan）后再试。",
        entry.port,
      );
    case "certificate_san_mismatch":
    case "certificate_expired":
      return hostT(
        locale,
        "检测到主机端口 {0} 当前提供的 TLS 证书已过期或未覆盖此连接地址，已阻止生成无效二维码。请重启主机或重新运行 tarobot pair --tailscale / --lan 刷新证书后再试。",
        entry.port,
      );
    case "wrong_host_identity":
      return hostT(
        locale,
        "检测到主机端口 {0} 当前响应的是另一台 TaroBird 主机，与当前主机身份不匹配，已阻止生成无效二维码。请停止占用端口 {0} 的其他主机实例，或更换空闲端口后重试。",
        entry.port,
      );
    case "unexpected_service":
      return hostT(
        locale,
        "检测到主机端口 {0} 当前由其他非 TaroBird 服务响应，已阻止生成无效二维码。请停止或调整占用端口 {0} 的服务，或运行 tarobot pair --tailscale --new-port（或 --lan --new-port）改用其他空闲端口。",
        entry.port,
      );
    default:
      return hostT(
        locale,
        "检测到主机端口 {0} 当前由其他服务返回了不同的 TLS 证书（例如 Tailscale Serve、反向代理或其他 HTTPS 服务占用了该端口），与本机私有证书不匹配，已阻止生成无效二维码。请停止或调整冲突服务的端口，或运行 tarobot pair --tailscale --new-port（或 --lan --new-port）改用其他空闲端口。",
        entry.port,
      );
  }
}

/** Non-blocking Host-side caution when the local self-check timed out or could
 * not reach the endpoint without observing a certificate conflict. */
export function hostRouteSelfCheckCautionMessage(
  entry: Pick<HostRouteSelfCheckEntry, "port">,
  locale?: Locale,
): string {
  return hostT(
    locale,
    "提示：未能在主机本机完成对端口 {0} 的 TLS 证书自检（连接超时或暂不可达），已继续生成二维码。如果手机扫码后提示证书不匹配，请检查端口 {0} 是否被 Tailscale Serve 或其他服务占用。",
    entry.port,
  );
}
