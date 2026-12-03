import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodexPickerCatalog } from "../src/runtime/codex-picker-catalog.js";
import { modelSettings } from "../src/runtime/model-settings.js";

let root: string, home: string, bot: string;
let catalog: CodexPickerCatalog;
const invalidated = vi.fn();
const accountRow = "fixture-alpha-model";
const row = (slug: string, visibility = "list") => ({ slug, visibility, supported_reasoning_levels: [{ effort: "high" }] });
const writeHome = (file: string, data: object | string) =>
  writeFile(path.join(home, file), typeof data === "string" ? data : JSON.stringify(data), { mode: 0o600 });
const native = (account: string) => ({
  identity: createHash("sha256").update(account).digest("hex"), fetched_at: new Date().toISOString(),
  client_version: "0.173.0", models: [row(accountRow), row("gpt-6-luna", "hide")],
});

beforeEach(async () => {
  invalidated.mockClear();
  root = await mkdtemp(path.join(os.tmpdir(), "codex-picker-source-"));
  home = path.join(root, "codex");
  bot = path.join(root, "bot");
  await mkdir(home);
  await mkdir(path.join(bot, "workspace"), { recursive: true });
  await writeFile(path.join(bot, "config.json"), JSON.stringify({ engine: "codex", model: "gpt-6-luna" }));
  await writeHome("auth.json", { OPENAI_API_KEY: "alpha" });
  await writeHome("probe-mode", "fallback");
  const env = {
    ...process.env, CODEX_HOME: home, CODEX_EXECUTABLE: path.resolve("tests/fixtures/codex-picker-probe.mjs"),
    TAROBOT_MODEL_DISCOVERY: "1",
  };
  catalog = new CodexPickerCatalog(bot, "fixture-only", () => env, invalidated);
});
afterEach(async () => {
  catalog.dispose();
  await rm(root, { recursive: true, force: true });
});

const origin = (file = path.join(home, "config.toml")) => ({ name: { type: "user", file } });
const explicit = async (trusted: boolean) => {
  await writeHome("config.toml", 'model_catalog_json = "owner-models.json"\n');
  await writeHome("owner-models.json", { models: [row(accountRow), row("gpt-6-luna", "hide"), row("fixture-not-in-cli")] });
  await writeHome("probe-config-read.json", {
    config: { model_catalog_json: path.join(home, "owner-models.json") },
    origins: { model_catalog_json: trusted ? origin() : { name: { type: "project" } } },
  });
};

it("accepts the host's effective explicit file without a native cache and invalidates edited contents", async () => {
  await explicit(true);
  expect(await catalog.get("owner")).toBeUndefined();
  const source = await catalog.get("owner", true);
  expect(source?.choices).toEqual([{ id: "", efforts: [""] }, { id: accountRow, efforts: ["", "high"] }]);
  expect(await source?.current()).toBe(true);
  expect(await access(path.join(home, "models_cache.json")).then(() => true, () => false)).toBe(false);
  const settings = await modelSettings(bot, "codex", 0, undefined, source);
  if (!settings.ok) throw new Error(settings.error);
  expect(await modelSettings(bot, "codex", 0, {
    revision: settings.settings.revision, model: accountRow, effort: "high",
  }, source)).toMatchObject({ ok: true, settings: { model: accountRow, effort: "high" } });

  await writeHome("owner-models.json", { models: [row("gpt-6-luna")] });
  await vi.waitFor(() => expect(invalidated).toHaveBeenCalled());
  expect(await source?.current()).toBe(false);
  expect(await catalog.get("owner")).toBeUndefined();
});

it("rejects a project override and an unproven native cache even with matching list rows", async () => {
  await explicit(false);
  await writeHome("models_cache.json", native("alpha"));
  expect(await catalog.get("owner", true)).toBeUndefined();
  await writeHome("config.toml", "");
  expect(await catalog.get("owner", true)).toBeUndefined();
});

it("uses an unchanged native cache for a verified endpoint and rejects the preceding account", async () => {
  const url = "https://fixture.invalid/models";
  await writeHome("config.toml", [
    'model_provider = "fixture"', '[model_providers.fixture]', 'name = "Fixture"', "model_catalog_url = " + JSON.stringify(url),
  ].join("\n"));
  await writeHome("probe-config-read.json", {
    config: { model_provider: "fixture", model_providers: { fixture: { model_catalog_url: url } } },
    origins: { model_provider: origin(), "model_providers.fixture.model_catalog_url": origin() },
  });
  const before = JSON.stringify(native("alpha"));
  await writeHome("models_cache.json", before);
  const source = await catalog.get("owner", true);
  expect(source?.choices.map(choice => choice.id)).toEqual(["", accountRow]);
  expect(await readFile(path.join(home, "models_cache.json"), "utf8")).toBe(before);

  await writeHome("auth.json", { OPENAI_API_KEY: "beta" });
  await vi.waitFor(() => expect(invalidated).toHaveBeenCalled());
  expect(await source?.current()).toBe(false);
  expect(await catalog.get("owner")).toBeUndefined();
  expect(await catalog.get("owner", true)).toBeUndefined();
});
