import type { CSSProperties } from "react";
import { useBotDirectory } from "./BotReferences.js";
import { configuredModelLabel, isHarnessBrand, modelBrandNames, resolveModelBrand, type ModelBrand, type ModelIdentity } from "./model-brand.js";
import { t, useLocale, type SupportedLocale } from "./i18n.js";
import openai from "./assets/model-brands/openai.svg";
import claude from "./assets/model-brands/claude.svg";
import antigravity from "./assets/model-brands/antigravity.svg";
import deepseek from "./assets/model-brands/deepseek.svg";
import kimi from "./assets/model-brands/kimi.svg";
import pi from "./assets/model-brands/pi.svg";
import omp from "./assets/model-brands/omp.svg";
import opencode from "./assets/model-brands/opencode.svg";
const icons: Record<ModelBrand, string> = { openai, claude, gemini: antigravity, deepseek, kimi, pi, omp, opencode };

export function describeModelBrand(identity?: ModelIdentity, match = resolveModelBrand(identity)): string | undefined {
  if (!match) return undefined;
  const configuredModel = configuredModelLabel(identity?.model);
  if (match.source === "model") return t("当前配置模型：{0}", configuredModel ?? identity?.model);
  if (isHarnessBrand(match.brand)) {
    return configuredModel
      ? t("{0} · 模型 {1}", modelBrandNames[match.brand], configuredModel)
      : t("引擎：{0}", modelBrandNames[match.brand]);
  }
  return t("引擎默认品牌：{0}，具体模型未指定", modelBrandNames[match.brand]);
}

export function formatBotNameAriaLabel(name: string, description: string | undefined, locale: SupportedLocale): string | undefined {
  if (!description) return undefined;
  return `${name}${locale === "en" ? ", " : locale === "ja" ? "、" : "，"}${description}`;
}

function BotBrandGlyph({ brand }: { brand: ModelBrand }) {
  return <span className="bot-brand-icon" aria-hidden="true" style={{ "--brand-icon": `url("${icons[brand]}")` } as CSSProperties}/>;
}

/** The name still carries the accessible description when its mark is shown separately. */
export function BotModelMark({ bot, className }: { bot: ModelIdentity; className: string }) {
  const match = resolveModelBrand(bot);
  return match && <span className={`bot-name-compact ${className}`} data-model-brand={match.brand} data-brand-source={match.source} title={describeModelBrand(bot, match)} aria-hidden="true">
    <BotBrandGlyph brand={match.brand}/>
  </span>;
}

/** Current Bot configuration, not attribution of a past message to a model. */
export function BotName({ id, name, bot, compact = false, hideBrandIcon = false }: { id: string; name: string; bot?: ModelIdentity; compact?: boolean; hideBrandIcon?: boolean }) {
  const locale = useLocale();
  const directory = useBotDirectory(), identity = bot ?? directory.find(value => value.id === id);
  const match = resolveModelBrand(identity);
  const description = describeModelBrand(identity, match);
  return <span className={`bot-name${compact ? " bot-name-compact" : ""}`} data-bot-name={id} data-model-brand={match?.brand} data-brand-source={match?.source} title={description} aria-label={formatBotNameAriaLabel(name, description, locale)}>
    <span className="bot-name-label">{name}</span>
    {match && !hideBrandIcon && <BotBrandGlyph brand={match.brand}/>}
  </span>;
}
