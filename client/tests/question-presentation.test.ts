import { afterEach, describe, expect, it } from "vitest";
import { setLocale, t } from "../src/i18n.js";
import { isDuplicateStepHeader, presentQuestionOption } from "../src/question-presentation.js";

describe("isDuplicateStepHeader", () => {
  it("returns true when header is empty or whitespace", () => {
    expect(isDuplicateStepHeader({ header: "", question: "这份示例报告你希望写多长?" })).toBe(true);
    expect(isDuplicateStepHeader({ header: "   ", question: "Favorite color?" })).toBe(true);
  });

  it("returns true when trimmed header matches trimmed question", () => {
    expect(isDuplicateStepHeader({
      header: "这份示例报告你希望写多长?",
      question: "这份示例报告你希望写多长?",
    })).toBe(true);
    expect(isDuplicateStepHeader({
      header: "  封面配色选哪一种？（上一份刚用过浅蓝方案） ",
      question: "封面配色选哪一种？（上一份刚用过浅蓝方案）",
    })).toBe(true);
  });

  it("returns false when header is a distinct short label", () => {
    expect(isDuplicateStepHeader({
      header: "连接方式",
      question: "你希望手机怎样连接主电脑？",
    })).toBe(false);
    expect(isDuplicateStepHeader({
      header: "同步内容",
      question: "请选择两项需要优先同步的内容。",
    })).toBe(false);
  });
});

describe("presentQuestionOption", () => {
  it("extracts leading recommended marker and trailing Chinese explanation", () => {
    const option = { label: "(Recommended) 中等篇幅（约 1200 字，要点完整、便于快速阅读）" };
    const presented = presentQuestionOption(option);

    expect(presented).toEqual({
      title: "中等篇幅",
      description: "约 1200 字，要点完整、便于快速阅读",
      recommended: true,
    });
    // Never mutates the original option label.
    expect(option.label).toBe("(Recommended) 中等篇幅（约 1200 字，要点完整、便于快速阅读）");
  });

  it("handles Chinese and Japanese leading recommended markers with fullwidth or ASCII parentheses", () => {
    expect(presentQuestionOption({ label: "（推荐） 稳妥灰度发布" })).toEqual({
      title: "稳妥灰度发布",
      description: undefined,
      recommended: true,
    });
    expect(presentQuestionOption({ label: "(推奨) デフォルト設定を使う" })).toEqual({
      title: "デフォルト設定を使う",
      description: undefined,
      recommended: true,
    });
    expect(presentQuestionOption({ label: "(recommended) Keep current branch" })).toEqual({
      title: "Keep current branch",
      description: undefined,
      recommended: true,
    });
  });

  it("splits trailing Chinese parenthetical explanations when no explicit description exists", () => {
    expect(presentQuestionOption({
      label: "较长篇幅（约 1600 字，把 5 个模块和细节全部讲透）",
    })).toEqual({
      title: "较长篇幅",
      description: "约 1600 字，把 5 个模块和细节全部讲透",
      recommended: false,
    });
    expect(presentQuestionOption({
      label: "简短篇幅（约 800 字，只列结论和下一步）",
    })).toEqual({
      title: "简短篇幅",
      description: "约 800 字，只列结论和下一步",
      recommended: false,
    });
  });

  it("preserves explicit option descriptions instead of splitting trailing parentheticals", () => {
    expect(presentQuestionOption({
      label: "(Recommended) 中等篇幅（约 1200 字，要点完整、便于快速阅读）",
      description: "来自协议的官方说明",
    })).toEqual({
      title: "中等篇幅（约 1200 字，要点完整、便于快速阅读）",
      description: "来自协议的官方说明",
      recommended: true,
    });
  });

  it("does not split short technical parens, trailing recommended tags, or short titles", () => {
    expect(presentQuestionOption({ label: "Claude (Opus)" })).toEqual({
      title: "Claude (Opus)",
      description: undefined,
      recommended: false,
    });
    expect(presentQuestionOption({ label: "自动选择（推荐）" })).toEqual({
      title: "自动选择（推荐）",
      description: undefined,
      recommended: false,
    });
    expect(presentQuestionOption({ label: "模式（五字内）" })).toEqual({
      title: "模式（五字内）",
      description: undefined,
      recommended: false,
    });
    expect(presentQuestionOption({ label: "A（这是一个超过六个字符的详细说明）" })).toEqual({
      title: "A（这是一个超过六个字符的详细说明）",
      description: undefined,
      recommended: false,
    });
    expect(presentQuestionOption({ label: "测试（      ）" })).toEqual({
      title: "测试（      ）",
      description: undefined,
      recommended: false,
    });
  });

  it("does not strip a label that consists solely of a recommended marker", () => {
    expect(presentQuestionOption({ label: "(Recommended)" })).toEqual({
      title: "(Recommended)",
      description: undefined,
      recommended: false,
    });
  });
});

describe("question step pill accessible name", () => {
  afterEach(() => setLocale("zh"));

  it.each(["zh", "en", "ja"] as const)("starts with the visible compact step label in %s (label in name)", (locale) => {
    setLocale(locale);
    const visible = t("第 {0} 题", 2);
    expect(t("第 {0} 题：{1}", 2, "Pick a layout").startsWith(visible)).toBe(true);
  });
});
