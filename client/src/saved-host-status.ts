import { connectionErrorMessage } from "./connection-verification.js";
import { networkHostBlocked, type ConnectedHost } from "./host-connections.js";
import type { RuntimeHost } from "./host-registry.js";
import { t } from "./i18n.js";

export type ExistingHostStatus = "revoked" | "pairing-required" | "mismatch" | "removing" | "paired";

export type SavedHostIssue =
  | { kind: "network-blocked"; label: string; detail: string; disableSettings: true }
  | { kind: "revoked"; label: string; detail: string; disableSettings: true }
  | { kind: "pairing-required"; label: string; detail: string; disableSettings: true }
  | { kind: "identity-mismatch"; label: string; detail: string; disableSettings: false }
  | { kind: "auth-rejected"; label: string; detail: string; disableSettings: false }
  | { kind: "removing"; label: string; detail: string; disableSettings: true }
  | { kind: "cache-mismatch"; label: string; detail: string; disableSettings: true }
  | { kind: "unavailable"; label: string; detail: string; disableSettings: true };

/** Classify a saved Host's local failure/staleness state so HostManager and
 * Pairing present actionable per-Host recovery without ever showing raw codes. */
export function savedHostIssue(entry: ConnectedHost, localHostKey = ""): SavedHostIssue | undefined {
  if (networkHostBlocked(entry, localHostKey)) {
    return {
      kind: "network-blocked",
      label: t("网络授权已失效"),
      detail: t("历史和草稿仍保留。再次连接需先移除此旧连接，再扫描新的配对二维码。"),
      disableSettings: true,
    };
  }
  if (entry.host.state === "removing") {
    return {
      kind: "removing",
      label: t("等待完成移除"),
      detail: connectionErrorMessage("host_removal_in_progress"),
      disableSettings: true,
    };
  }
  if (entry.connection?.isRevoked) {
    return {
      kind: "revoked",
      label: t("设备授权已撤销"),
      detail: t("历史和草稿仍保留。再次连接需先移除此旧连接，再扫描新的配对二维码。"),
      disableSettings: true,
    };
  }
  if (entry.connection?.isPairingRequired) {
    return {
      kind: "pairing-required",
      label: t("需要重新配对"),
      detail: entry.connection.state.error ?? connectionErrorMessage("device_pairing_required"),
      disableSettings: true,
    };
  }
  if (entry.connection?.state.routeDiagnosis?.code === "identity-mismatch") {
    return {
      kind: "identity-mismatch",
      label: t("主机身份不匹配"),
      detail: entry.connection.state.routeDiagnosis.message,
      disableSettings: false,
    };
  }
  if (entry.connection?.isAuthRejected) {
    return {
      kind: "auth-rejected",
      label: t("设备授权已失效"),
      detail: entry.connection.state.error ?? connectionErrorMessage("untrusted_device"),
      disableSettings: false,
    };
  }
  if (entry.connection?.isClosed) {
    return {
      kind: "unavailable",
      label: t("连接已停止"),
      detail: entry.connection.state.error ?? connectionErrorMessage("local_cache_unavailable"),
      disableSettings: true,
    };
  }
  if (!entry.connection && entry.error) {
    const mismatch = entry.error === "host_cache_identity_mismatch"
      || entry.error === "local_reset_in_progress"
      || entry.error === "host_removal_in_progress";
    return {
      kind: mismatch ? "cache-mismatch" : "unavailable",
      label: mismatch ? t("本地缓存不一致") : t("连接不可用"),
      detail: connectionErrorMessage(entry.error),
      disableSettings: true,
    };
  }
  if (!entry.connection && entry.host.state === "preparing") {
    return {
      kind: "unavailable",
      label: t("连接未完成"),
      detail: t("此主机连接尚未完成准备。可先重试，或在移除此旧连接后重新配对；无需清除应用数据。"),
      disableSettings: true,
    };
  }
  return undefined;
}

export function existingHostPairingStatus(entry: ConnectedHost | undefined, localHostKey = ""): ExistingHostStatus | undefined {
  if (!entry || entry.connection?.identity.pendingPairing) return undefined;
  const issue = savedHostIssue(entry, localHostKey);
  if (!issue) return "paired";
  if (issue.kind === "identity-mismatch") return entry.connection?.isAuthRejected ? "revoked" : "paired";
  if (issue.kind === "removing") return "removing";
  if (issue.kind === "pairing-required") return "pairing-required";
  if (issue.kind === "cache-mismatch" || issue.kind === "unavailable") return "mismatch";
  return "revoked";
}

export function beforePairRefusalMessage(existing: RuntimeHost, entry: ConnectedHost | undefined, localHostKey = ""): string {
  if (entry?.connection?.identity.pendingPairing) {
    return t("这台主机已有未完成的配对申请。请返回该申请，扫描或粘贴新的连接码。");
  }
  if (existing.state === "removing") {
    return t("这台主机的旧连接尚未清理完成。请先在「此设备的连接」中完成清理，再重新配对。");
  }
  const issue = entry ? savedHostIssue(entry, localHostKey) : undefined;
  const requiresRemoval = Boolean(
    existing.networkBlocked
    || existing.state === "preparing"
    || (issue && (issue.kind !== "identity-mismatch" || entry?.connection?.isAuthRejected)),
  );
  if (requiresRemoval) {
    return t("请先在「此设备的连接」移除此旧连接，再重新配对。历史和草稿会在移除前提示。");
  }
  return t("此主机已经添加。请在「设置 → 网络与连接 → 此设备的连接」中选择对应主机，打开连接设置并更新线路。");
}
