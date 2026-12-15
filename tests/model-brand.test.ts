import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { configuredModelLabel, modelBrandNames, resolveModelBrand } from "../client/src/model-brand.js";
import { CODEX_MODEL_CHOICES } from "../src/codex/model-capabilities.js";
import { CLAUDE_MODEL_CHOICES } from "../src/state/instance-config.js";

describe("Bot model brand", () => {
  it.each([
    ["gpt-6-astra", "openai"], ["openai/o3-mini", "openai"], ["o1", "openai"], ["gpt-oss-120b", "openai"],
    ["gpt-6.1-sol", "openai"], ["openai/gpt-6-luna", "openai"], ["sol", "openai"], [" LUNA ", "openai"],
    ["openai/astra", "openai"], ["terra", "openai"], ["openai/sol", "openai"], ["openai/luna", "openai"],
    ["claude-opus-5-5[1m]", "claude"], ["anthropic/claude-sonnet-4.5", "claude"], ["sonnet", "claude"], ["us.anthropic.claude-opus-4-1:0", "claude"],
    ["Sonnet 4.6", "claude"], ["haiku", "claude"], ["anthropic/claude-haiku-4-5", "claude"],
    ["fable", "claude"], ["Fable5", "claude"], ["fable-5", "claude"], [" Fable 5 ", "claude"],
    ["anthropic/fable-5[1m]", "claude"], ["claude-fable-5", "claude"], ["us.anthropic.fable-5:0", "claude"],
    ["google/gemini-3.7-pro-high", "gemini"], ["DeepSeek-V4", "deepseek"], ["deepseek/deepseek-reasoner", "deepseek"],
    ["kimi-code/k3", "kimi"], ["moonshot-v1-128k", "kimi"], ["kimi-k2-thinking", "kimi"],
    ["opencode/big-pickle", "opencode"], ["opencode/muse-ember-1.1-free", "opencode"],
  ])("recognizes %s regardless of non-harness runtime engine", (model, brand) => {
    expect(resolveModelBrand({ engine: "antigravity", model })).toEqual({ brand, source: "model" });
  });

  it.each([
    ...CODEX_MODEL_CHOICES.map(model => [model, "openai"]),
    ...CLAUDE_MODEL_CHOICES.map(model => [model, "claude"]),
  ])("covers the configured model catalog entry %s", (model, brand) => {
    expect(resolveModelBrand({ model })).toEqual({ brand, source: "model" });
  });

  it.each([
    undefined,
    "",
    "   ",
    "default",
    "DEFAULT",
    "auto",
    "deepseek/deepseek-v4-pro",
    "openai-codex/gpt-6.2-sol",
    "anthropic/claude-opus-5-5",
    "google/gemini-3.7-pro",
    "kimi-code/k3",
    "zai/glm-5",
    "minimax/MiniMax-M2",
    "custom-provider/private-alias",
  ])("always resolves Pi Bots to the pi harness brand regardless of model (%s)", (model) => {
    expect(resolveModelBrand({ engine: "pi", model })).toEqual({ brand: "pi", source: "engine" });
    expect(resolveModelBrand({ engine: " PI ", model })).toEqual({ brand: "pi", source: "engine" });
  });

  it.each([
    undefined,
    "",
    "   ",
    "default",
    "DEFAULT",
    "auto",
    "openai-codex/gpt-6.2-sol",
    "deepseek/deepseek-v4-pro",
    "anthropic/claude-sonnet-4.5",
    "google/gemini-3.7-pro",
    "kimi-code/k3",
    "zai/glm-5",
    "minimax/MiniMax-M2",
    "custom-provider/private-alias",
  ])("always resolves OMP Bots to the omp harness brand regardless of model (%s)", (model) => {
    expect(resolveModelBrand({ engine: "omp", model })).toEqual({ brand: "omp", source: "engine" });
    expect(resolveModelBrand({ engine: " OMP ", model })).toEqual({ brand: "omp", source: "engine" });
  });

  it("keeps unchanged rules for non-harness engines", () => {
    expect(resolveModelBrand({ engine: "codex", model: "" })).toEqual({ brand: "openai", source: "engine" });
    expect(resolveModelBrand({ engine: "codex", model: "default" })).toEqual({ brand: "openai", source: "engine" });
    expect(resolveModelBrand({ engine: "codex", model: "auto" })).toEqual({ brand: "openai", source: "engine" });
    expect(resolveModelBrand({ engine: "claude", model: "" })).toEqual({ brand: "claude", source: "engine" });
    expect(resolveModelBrand({ engine: "antigravity", model: "default" })).toEqual({ brand: "gemini", source: "engine" });
    expect(resolveModelBrand({ engine: "agy", model: "" })).toEqual({ brand: "gemini", source: "engine" });
    expect(resolveModelBrand({ engine: "deepseek", model: "" })).toEqual({ brand: "deepseek", source: "engine" });
    expect(resolveModelBrand({ engine: "kimi", model: "auto" })).toEqual({ brand: "kimi", source: "engine" });

    for (const engine of ["codex", "claude", "antigravity", "agy", "deepseek", "kimi"]) {
      for (const model of ["zai/glm-5", "minimax/MiniMax-M2", "my-gpt-alias", "sonnet-custom-router/proxy", "gptish", "o10", "qwen-3", "custom", "not-claude", "fabled", "fable5custom", "my-fable-alias", "fable-router/proxy", "solar", "lunar", "astral", "terraform", "sol-alias", "luna-router/proxy"]) {
        expect(resolveModelBrand({ engine, model })).toBeUndefined();
      }
    }
    expect(resolveModelBrand()).toBeUndefined();
    expect(resolveModelBrand({ engine: "custom" })).toBeUndefined();
    expect(resolveModelBrand({ engine: "constructor" })).toBeUndefined();
  });

  it("normalizes explicit configured model names and exposes pi/omp display names", () => {
    expect(modelBrandNames.pi).toBe("Pi");
    expect(modelBrandNames.omp).toBe("oh-my-pi");
    expect(configuredModelLabel(undefined)).toBeUndefined();
    expect(configuredModelLabel("")).toBeUndefined();
    expect(configuredModelLabel("   ")).toBeUndefined();
    expect(configuredModelLabel("default")).toBeUndefined();
    expect(configuredModelLabel(" DEFAULT ")).toBeUndefined();
    expect(configuredModelLabel("auto")).toBeUndefined();
    expect(configuredModelLabel(" Auto ")).toBeUndefined();
    expect(configuredModelLabel(" deepseek/deepseek-v4-pro ")).toBe("deepseek/deepseek-v4-pro");
  });

  it("records provenance and exact sha256 for every bundled model-brand SVG", () => {
    const dir = path.resolve(import.meta.dirname, "..", "client", "src", "assets", "model-brands");
    const provenance = JSON.parse(readFileSync(path.join(dir, "provenance.json"), "utf8")) as {
      assets: Array<{ name: string; sha256: string; license?: string; url?: string; repository?: string }>;
    };
    const byName = new Map(provenance.assets.map(entry => [entry.name, entry]));
    const svgs = readdirSync(dir).filter(name => name.endsWith(".svg")).sort();
    expect(svgs).toEqual(["antigravity.svg", "claude.svg", "deepseek.svg", "kimi-dark.svg", "kimi.svg", "omp-color.svg", "omp.svg", "openai.svg", "opencode-dark.svg", "opencode.svg", "pi.svg"]);
    for (const file of svgs) {
      const name = file.slice(0, -4);
      const entry = byName.get(name);
      expect(entry, `Missing provenance entry for ${file}`).toBeDefined();
      const digest = createHash("sha256").update(readFileSync(path.join(dir, file))).digest("hex");
      expect(entry?.sha256).toBe(digest);
    }
    expect(byName.get("omp-color")?.license).toBe("MIT");
    expect(byName.get("antigravity")?.url).toMatch(/antigravity-color\.svg$/);
    expect(byName.get("pi")?.license).toBeTruthy();
    expect(byName.get("pi")?.url).toBeTruthy();
    expect(byName.get("omp")?.license).toBeTruthy();
    expect(byName.get("omp")?.repository).toBeTruthy();
    expect(byName.get("opencode")?.license).toBeTruthy();
    expect(byName.get("opencode")?.repository).toBeTruthy();
  });
});
