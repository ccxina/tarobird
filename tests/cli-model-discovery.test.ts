import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseClaudeModels, parseCodexModels, resetModelDiscoveryCacheForTest } from "../src/runtime/cli-model-discovery.js";
import { fallbackModelCatalog, modelCatalog, readModelCatalogAnswer } from "../src/runtime/model-catalog.js";

const extendedCodexModels = ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.3-astra"] as const;

describe("installed CLI model discovery", () => {
  let root: string;
  beforeEach(async () => { resetModelDiscoveryCacheForTest(); root = await mkdtemp(path.join(os.tmpdir(), "tarobot-model-discovery-")); });
  afterEach(async () => { resetModelDiscoveryCacheForTest(); await rm(root, { recursive: true, force: true }); });
  const env = (extra: NodeJS.ProcessEnv) => ({ ...process.env, TAROBOT_MODEL_DISCOVERY: "1", FIXTURE_ARGS_FILE: path.join(root, "args.json"), ...extra });
  const builtIn = (engine: "claude" | "codex") => modelCatalog(engine, { ...process.env, TAROBOT_MODEL_DISCOVERY: "0" });
  const all = ["", "low", "medium", "high", "xhigh", "max"];

  it("lists Claude Code's own models and names what the default and each alias resolve to", async () => {
    const choices = await modelCatalog("claude", env({ CLAUDE_EXECUTABLE: path.resolve("tests/fixtures/claude-models.mjs") }));
    expect(choices.map(choice => [choice.id, choice.label ?? null])).toEqual([
      ["", "Fable 5.2"], ["opus", "Opus 5.5 (opus)"], ["fable", "Fable 5.2 (fable)"], ["haiku", "Haiku 5.5 (haiku)"],
      ["claude-haiku-4-5-20251001", "Haiku 4.5"], ["claude-fable-5-1", "Fable 5.1"], ["claude-fable-5-3", "Fable 5.3"],
      // Built-in entries the CLI did not list stay selectable.
      ["claude-opus-5-5[1m]", null], ["sonnet", null],
    ]);
    const efforts = (id: string) => choices.find(choice => choice.id === id)?.efforts;
    expect(efforts("fable")).toEqual(all);
    expect(efforts("claude-fable-5-3")).toEqual(["", "low", "high"]);
    // Haiku 5.5 advertises all five effort levels; legacy Haiku 4.5 stays effort-free.
    expect(efforts("haiku")).toEqual(all);
    expect(efforts("claude-haiku-4-5-20251001")).toEqual([""]);
    // Older Claude Code CLIs where `haiku` does not support effort still expose [""].
    expect(parseClaudeModels({
      models: [{ value: "haiku", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", supportsEffort: false }],
    }).models[0]?.efforts).toEqual([""]);
    // Read-only: a skipped-customisation initialize, never a prompt or a --model.
    const args = JSON.parse(await readFile(path.join(root, "args.json"), "utf8")) as string[];
    expect(args).toEqual(expect.arrayContaining(["-p", "--input-format", "stream-json", "--safe-mode", "--no-chrome"]));
    expect(args).not.toContain("--model");
  });

  it("uses Codex CLI's answered model list exclusively, offering only efforts TaroBird will run", async () => {
    const { choices, answered } = await readModelCatalogAnswer("codex", env({ CODEX_EXECUTABLE: path.resolve("tests/fixtures/codex-models.mjs") }));
    const discovered = ["", "gpt-6.1-sol", ...extendedCodexModels, "gpt-6-luna", "gpt-6.2-fixture-sol"];
    expect(answered).toBe(true);
    expect(choices.map(choice => choice.id)).toEqual(discovered);
    expect(choices.find(choice => choice.id === "gpt-6.2-sol")?.label).toBe("GPT-6.2-Sol");
    expect(choices.some(choice => choice.id === "gpt-6-astra")).toBe(false);
    expect(choices.find(choice => choice.id === "gpt-6.1-sol")?.efforts).toEqual([...all, "ultra"]);
    expect(choices.find(choice => choice.id === "gpt-6-luna")?.efforts).toEqual(all);
    expect(choices.find(choice => choice.id === "gpt-6.2-fixture-sol")?.efforts).toEqual(["", "low", "medium", "high", "xhigh"]);
    expect(choices.some(choice => choice.id === "gpt-internal")).toBe(false);
    expect(JSON.parse(await readFile(path.join(root, "args.json"), "utf8"))).toEqual(["app-server"]);
    for (const model of extendedCodexModels) {
      expect.soft(choices.find(choice => choice.id === model)?.efforts, model).toEqual([...all, "ultra", ...(model === "gpt-6.3-astra" ? ["persistent"] : [])]);
    }
  });

  it("keeps the built-in list when the CLI is missing or discovery is off", async () => {
    expect(await modelCatalog("claude", env({ CLAUDE_EXECUTABLE: path.join(root, "missing-claude") }))).toEqual(await builtIn("claude"));
    expect(await modelCatalog("codex", { ...env({ CODEX_EXECUTABLE: path.resolve("tests/fixtures/codex-models.mjs") }), TAROBOT_MODEL_DISCOVERY: "0" })).toEqual(await builtIn("codex"));
    await expect(readFile(path.join(root, "args.json"), "utf8")).rejects.toThrow();
  });

  it("includes the verified Codex efforts in the unavailable and disabled discovery fallbacks", async () => {
    const fallback = fallbackModelCatalog("codex");
    expect(await readModelCatalogAnswer("codex", env({ CODEX_EXECUTABLE: path.join(root, "missing-codex") }))).toEqual(fallback);
    expect(await readModelCatalogAnswer("codex", env({ TAROBOT_MODEL_DISCOVERY: "0" }))).toEqual(fallback);
    expect(fallback.answered).toBe(false);
    expect(fallback.choices[0]).toEqual({ id: "", efforts: ["", "low", "medium", "high", "xhigh"] });
    expect(fallback.choices.find(choice => choice.id === "gpt-6-luna")?.efforts).toEqual(all);
    expect(fallback.choices.some(choice => choice.id === "gpt-6.2-fixture-sol")).toBe(false);
    for (const model of extendedCodexModels) {
      expect.soft(fallback.choices.find(choice => choice.id === model)?.efforts, model).toEqual([...all, "ultra", ...(model === "gpt-6.3-astra" ? ["persistent"] : [])]);
    }
    expect(fallback.choices.filter(choice => choice.efforts.includes("persistent")).map(choice => choice.id)).toEqual(["gpt-6.3-astra"]);
  });

  it("ignores malformed rows", () => {
    expect(parseClaudeModels(undefined)).toEqual({ models: [] });
    expect(parseClaudeModels({ models: [{ value: "x\ny" }, { value: "default" }, { value: "ok", displayName: "\u0007" }] })).toEqual({ models: [{ id: "ok", efforts: [""] }] });
    expect(parseCodexModels([null, { model: "a b" }, { model: "ok", supportedReasoningEfforts: ["high", "bogus"] }])).toEqual({ models: [{ id: "ok", efforts: ["", "high"] }] });
  });
});
