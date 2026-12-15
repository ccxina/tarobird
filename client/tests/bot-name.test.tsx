import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useSyncExternalStore: <T,>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ) => actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot ?? getSnapshot),
  };
});

import { BotName, describeModelBrand } from "../src/BotName.js";
import { setLocale, type SupportedLocale } from "../src/i18n.js";
import type { ModelIdentity } from "../src/model-brand.js";

afterEach(() => setLocale("zh"));

function renderBot(name: string, bot?: ModelIdentity, locale: SupportedLocale = "zh"): string {
  setLocale(locale);
  return renderToStaticMarkup(<BotName id="bot-1" name={name} bot={bot} />);
}

function attr(markup: string, name: string): string | undefined {
  const match = markup.match(new RegExp(`${name}="([^"]*)"`));
  return match?.[1];
}

describe("BotName brand badge, tooltip, and aria-label", () => {
  it.each<[SupportedLocale, string, string, string]>([
    ["zh", "Pi · 模型 deepseek/deepseek-v4-pro", "Pi助手，Pi · 模型 deepseek/deepseek-v4-pro", "引擎：Pi"],
    ["en", "Pi · model deepseek/deepseek-v4-pro", "Pi助手, Pi · model deepseek/deepseek-v4-pro", "Engine: Pi"],
    ["ja", "Pi · モデル deepseek/deepseek-v4-pro", "Pi助手、Pi · モデル deepseek/deepseek-v4-pro", "エンジン：Pi"],
  ])("formats Pi tooltip and aria-label in %s", (locale, withModelTitle, withModelAria, unsetTitle) => {
    const withModel = renderBot("Pi助手", { engine: "pi", model: "deepseek/deepseek-v4-pro" }, locale);
    expect(attr(withModel, "data-model-brand")).toBe("pi");
    expect(attr(withModel, "data-brand-source")).toBe("engine");
    expect(withModel).toContain('class="bot-brand-icon"');
    expect(attr(withModel, "title")).toBe(withModelTitle);
    expect(attr(withModel, "aria-label")).toBe(withModelAria);
    expect(withModelTitle).not.toMatch(/未指定|not specified/);

    for (const model of [undefined, "", "default", "auto"]) {
      const unset = renderBot("Pi助手", { engine: "pi", model }, locale);
      expect(attr(unset, "data-model-brand")).toBe("pi");
      expect(attr(unset, "data-brand-source")).toBe("engine");
      expect(unset).toContain('class="bot-brand-icon"');
      expect(attr(unset, "title")).toBe(unsetTitle);
      expect(attr(unset, "aria-label")).toContain(unsetTitle);
    }
  });

  it.each<[SupportedLocale, string, string, string]>([
    ["zh", "oh-my-pi · 模型 openai-codex/gpt-6.2-sol", "OMP助手，oh-my-pi · 模型 openai-codex/gpt-6.2-sol", "引擎：oh-my-pi"],
    ["en", "oh-my-pi · model openai-codex/gpt-6.2-sol", "OMP助手, oh-my-pi · model openai-codex/gpt-6.2-sol", "Engine: oh-my-pi"],
    ["ja", "oh-my-pi · モデル openai-codex/gpt-6.2-sol", "OMP助手、oh-my-pi · モデル openai-codex/gpt-6.2-sol", "エンジン：oh-my-pi"],
  ])("formats OMP tooltip and aria-label in %s", (locale, withModelTitle, withModelAria, unsetTitle) => {
    const withModel = renderBot("OMP助手", { engine: "omp", model: "openai-codex/gpt-6.2-sol" }, locale);
    expect(attr(withModel, "data-model-brand")).toBe("omp");
    expect(attr(withModel, "data-brand-source")).toBe("engine");
    expect(withModel).toContain('class="bot-brand-icon"');
    expect(attr(withModel, "title")).toBe(withModelTitle);
    expect(attr(withModel, "aria-label")).toBe(withModelAria);
    expect(withModelTitle).not.toMatch(/未指定|not specified/);

    const unrecognized = renderBot("OMP助手", { engine: "omp", model: "zai/glm-5" }, locale);
    expect(attr(unrecognized, "data-model-brand")).toBe("omp");
    expect(attr(unrecognized, "title")).toContain("zai/glm-5");

    for (const model of [undefined, "", "default", "auto"]) {
      const unset = renderBot("OMP助手", { engine: "omp", model }, locale);
      expect(attr(unset, "data-model-brand")).toBe("omp");
      expect(attr(unset, "data-brand-source")).toBe("engine");
      expect(unset).toContain('class="bot-brand-icon"');
      expect(attr(unset, "title")).toBe(unsetTitle);
      expect(attr(unset, "aria-label")).toContain(unsetTitle);
    }
  });

  it("preserves existing tooltip and badge rules for non-harness engines", () => {
    setLocale("zh");
    expect(describeModelBrand({ engine: "codex", model: "gpt-6-astra" })).toBe("当前配置模型：gpt-6-astra");
    expect(describeModelBrand({ engine: "codex", model: "" })).toBe("引擎默认品牌：OpenAI，具体模型未指定");
    expect(describeModelBrand({ engine: "antigravity", model: "claude-opus-5-5" })).toBe("当前配置模型：claude-opus-5-5");
    expect(describeModelBrand({ engine: "agy", model: "default" })).toBe("引擎默认品牌：Gemini，具体模型未指定");
    expect(describeModelBrand({ engine: "codex", model: "zai/glm-5" })).toBeUndefined();

    setLocale("en");
    expect(describeModelBrand({ engine: "codex", model: "gpt-6-astra" })).toBe("Configured model: gpt-6-astra");
    expect(describeModelBrand({ engine: "codex", model: "auto" })).toBe("Engine default brand: OpenAI; model not specified");

    setLocale("ja");
    expect(describeModelBrand({ engine: "claude", model: "claude-opus-5-5" })).toBe("設定モデル：claude-opus-5-5");
    expect(describeModelBrand({ engine: "claude", model: "" })).toBe("エンジンのデフォルトブランド：Claude（モデル未指定）");

    const unknown = renderBot("AliasBot", { engine: "codex", model: "zai/glm-5" }, "en");
    expect(unknown).not.toContain("bot-brand-icon");
    expect(attr(unknown, "data-model-brand")).toBeUndefined();
    expect(attr(unknown, "title")).toBeUndefined();
    expect(attr(unknown, "aria-label")).toBeUndefined();
  });
});
