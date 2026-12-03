import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodexPickerCatalog, type CodexPickerCatalogRead } from "../src/runtime/codex-picker-catalog.js";
import { modelSettings } from "../src/runtime/model-settings.js";

let root: string, home: string, bot: string, env: NodeJS.ProcessEnv;
let catalog: CodexPickerCatalog;
const invalidated = vi.fn();
const accountRow = "fixture-alpha-model";
const writeHome = (file: string, data: object | string) =>
  writeFile(path.join(home, file), typeof data === "string" ? data : JSON.stringify(data), { mode: 0o600 });
const exists = (file: string) => access(file).then(() => true, () => false);
const newCatalog = () => new CodexPickerCatalog(bot, "fixture-only", () => env, invalidated);

beforeEach(async () => {
  invalidated.mockClear();
  root = await mkdtemp(path.join(os.tmpdir(), "codex-picker-source-"));
  home = path.join(root, "codex");
  bot = path.join(root, "bot");
  await mkdir(home);
  await mkdir(path.join(bot, "workspace"), { recursive: true });
  await writeFile(path.join(bot, "config.json"), JSON.stringify({ engine: "codex", model: "gpt-6-luna" }));
  await writeHome("auth.json", { OPENAI_API_KEY: "alpha" });
  env = {
    ...process.env, CODEX_HOME: home, CODEX_EXECUTABLE: path.resolve("tests/fixtures/codex-picker-probe.mjs"),
    TAROBOT_MODEL_DISCOVERY: "1",
  };
  catalog = newCatalog();
});
afterEach(async () => {
  catalog.dispose();
  await rm(root, { recursive: true, force: true });
});

it("uses the CLI's explicit catalog without a native cache and invalidates file edits", async () => {
  await writeHome("config.toml", 'model_catalog_json = "owner-models.json"\n');
  await writeHome("owner-models.json", { models: [
    { slug: accountRow, visibility: "list", efforts: ["high"] },
    { slug: "gpt-6-luna", visibility: "hide", efforts: ["high"] },
  ] });
  await writeHome("probe-mode", "explicit");
  expect(await catalog.get("owner")).toBeUndefined();
  const source = await catalog.get("owner", { refresh: true });
  expect(source?.choices).toEqual([{ id: "", efforts: [""] }, { id: accountRow, efforts: ["", "high"] }]);
  expect(await source?.current()).toBe(true);
  expect(await exists(path.join(home, "models_cache.json"))).toBe(false);
  const settings = await modelSettings(bot, "codex", 0, undefined, source);
  if (!settings.ok) throw new Error(settings.error);
  expect(await modelSettings(bot, "codex", 0, {
    revision: settings.settings.revision, model: accountRow, effort: "high",
  }, source)).toMatchObject({ ok: true, settings: { model: accountRow, effort: "high" } });

  await writeHome("owner-models.json", { models: [] });
  await vi.waitFor(() => expect(invalidated).toHaveBeenCalled());
  expect(await source?.current()).toBe(false);
  expect(await catalog.get("owner")).toBeUndefined();
});

it("uses a successful unchanged native list and reuses it on restart only for the same account", async () => {
  const nativeFile = path.join(home, "models_cache.json");
  await writeHome("models_cache.json", { fetched_at: new Date().toISOString(), models: [accountRow] });
  await writeHome("probe-mode", "cached");
  const before = await readFile(nativeFile, "utf8");
  const result = await catalog.get("owner", { refresh: true });
  expect(result?.choices.map(choice => choice.id)).toContain(accountRow);
  expect(await readFile(nativeFile, "utf8")).toBe(before);

  catalog.dispose();
  catalog = newCatalog();
  expect((await catalog.get("owner"))?.revision).toBe(result?.revision);
  await writeHome("auth.json", { OPENAI_API_KEY: "beta" });
  expect(await catalog.get("owner")).toBeUndefined();
  expect(await result?.current()).toBe(false);
  const changed = await catalog.get("owner", { refresh: true });
  expect(changed?.choices.map(choice => choice.id)).toContain("fixture-beta-model");
  expect(changed?.choices.map(choice => choice.id)).not.toContain(accountRow);
});

it.each(["error", "partial"])("rejects a %s native list without publishing partial or static rows", async mode => {
  await writeHome("probe-mode", mode);
  expect(await catalog.get("owner", { refresh: true })).toBeUndefined();
  expect(await catalog.get("owner")).toBeUndefined();
  expect(await exists(path.join(bot, "codex-picker-catalog.json"))).toBe(false);
});

it("can read and save with an opaque account, using a fresh CLI check and a view-local receipt", async () => {
  await writeHome("config.toml", 'cli_auth_credentials_store = "keyring"\n');
  await writeHome("probe-mode", "cached");
  const view = "fixture-view";
  const source = await catalog.get("owner", { refresh: true, view });
  expect(source?.choices.map(choice => choice.id)).toContain(accountRow);
  expect(await catalog.get("owner")).toBeUndefined();
  expect(await catalog.get("owner", { view: "other-view" })).toBeUndefined();
  expect(await catalog.get("owner", { view: "other-view", write: true })).toBeUndefined();
  expect(await exists(path.join(bot, "codex-picker-catalog.json"))).toBe(false);

  const beforeWrite = await modelSettings(bot, "codex", 0, undefined, source);
  if (!beforeWrite.ok) throw new Error(beforeWrite.error);
  const verifiedWrite = await catalog.get("owner", { view, write: true });
  expect(verifiedWrite?.revision).toBe(source?.revision);
  expect(await modelSettings(bot, "codex", 0, {
    revision: beforeWrite.settings.revision, model: accountRow, effort: "high",
  }, verifiedWrite)).toMatchObject({ ok: true, settings: { model: accountRow } });
  expect((await readFile(path.join(home, "probe-count"), "utf8")).match(/list/g)).toHaveLength(2);

  catalog.dispose();
  catalog = newCatalog();
  expect(await catalog.get("owner", { view })).toBeUndefined();
});

it("keeps the supported Codex efforts when following the default model", async () => {
  const source: CodexPickerCatalogRead = {
    choices: [{ id: "", efforts: [""] }, { id: accountRow, efforts: ["", "high"] }],
    revision: "catalog-fixture", needsRefresh: false, current: async () => true,
  };
  const settings = await modelSettings(bot, "codex", 0, undefined, source);
  if (!settings.ok) throw new Error(settings.error);
  expect(settings.settings.choices.find(choice => choice.id === "")?.efforts).toEqual(settings.settings.customEfforts);
  expect(await modelSettings(bot, "codex", 0, {
    revision: settings.settings.revision, model: "", effort: "high",
  }, source)).toMatchObject({ ok: true, settings: { model: "", effort: "high" } });
});
