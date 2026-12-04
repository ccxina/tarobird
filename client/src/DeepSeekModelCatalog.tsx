import type { BotCatalogFailureReason } from "../../src/client-protocol/bots.js";
import { t } from "./i18n.js";

type Status = "ready" | "no-models" | "unavailable" | undefined;
/** Older Hosts keep their manual settings contract; only an explicit catalog
 * failure blocks new choices. The Host revalidates every submitted choice. */
export function deepSeekCatalogBlocked(engine: string, status: Status) {
  return engine === "deepseek" && status !== undefined && status !== "ready";
}
export function deepSeekCreationCatalogUnavailableText(reason?: BotCatalogFailureReason) {
  switch (reason) {
    case "timeout": return t("读取 DeepSeek 模型目录超时。请重新读取模型。");
    case "provider_failure": return t("DeepSeek 提供商未能返回模型目录。请在运行主机上检查提供商配置与授权，然后重新读取模型。");
    default: return t("暂未完整读取 DeepSeek 模型目录。请重新读取模型。");
  }
}
export function DeepSeekModelCatalogNotice({ status, defaultUnavailable = false, unavailableText }: { status: Status; defaultUnavailable?: boolean; unavailableText?: string }) {
  if (status === "ready") return defaultUnavailable ? <p className="dashboard-notice" role="status">{t("主机上的 DeepSeek Harness 未设置可用的默认模型，无法跟随默认。请选择具体模型；不会自动替你选择。")}</p> : null;
  return <p className="dashboard-notice" role="status">{status === "no-models"
    ? t("DeepSeek 未提供可用模型。请检查主机上的提供商配置与授权，然后重新读取；已保存的选择和当前填写内容会保留。")
    : status === "unavailable"
      ? unavailableText ?? t("暂未完整读取 DeepSeek 模型目录。请检查主机上的提供商配置与授权，然后重新读取；已保存的选择和当前填写内容会保留。")
      : t("此主机未提供 DeepSeek 模型目录。可继续使用已有选项或手工填写，更新主机后可读取完整目录。")}</p>;
}
export function deepSeekDesktopSourceUnavailableText() {
  return t("主机上找不到可用的 DeepSeek Desktop 配置。请先打开原生 Desktop 完成初始化。若 Desktop 使用独立目录，请在主机设置 TAROBOT_DSH_DESKTOP_HOME。");
}
export function deepSeekCreationErrorText(error: unknown): string | undefined {
  switch (error instanceof Error ? error.message : "") {
    case "model_catalog_timeout": return deepSeekCreationCatalogUnavailableText("timeout");
    case "model_catalog_provider_failure": return deepSeekCreationCatalogUnavailableText("provider_failure");
    case "model_catalog_unavailable": return deepSeekCreationCatalogUnavailableText();
    default: return deepSeekSettingsErrorText(error);
  }
}
export function deepSeekSettingsErrorText(error: unknown): string | undefined {
  switch (error instanceof Error ? error.message : "") {
    case "deepseek_desktop_source_unavailable":
      return deepSeekDesktopSourceUnavailableText();
    case "model_catalog_unavailable": case "effort_catalog_unavailable":
      return t("暂未完整读取 DeepSeek 模型目录。请检查主机上的提供商配置与授权，然后重新读取；已保存的选择和当前填写内容会保留。");
    case "model_unavailable": case "effort_model_unavailable":
      return t("所选模型已不在主机目录中。请重新读取并选择可用模型；已保存的设置不会被清除。");
    default: return undefined;
  }
}
