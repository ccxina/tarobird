import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MODEL_CATALOG_FRESH_MS, MODEL_CATALOG_RETRY_MS, MODEL_CATALOG_STALE_MS, ModelCatalogCache, engineStateFiles } from "../src/hub/model-catalog-cache.js";
import type { ModelCatalogOptions, ModelCatalogRead } from "../src/runtime/model-catalog.js";

let root: string, env: NodeJS.ProcessEnv, clock: number;
const answer = (id: string): ModelCatalogRead => ({ choices: [{ id: "", efforts: [""] }, { id, efforts: [""] }], answered: true });
const unanswered: ModelCatalogRead = { choices: [{ id: "", efforts: [""] }], answered: false };
type Call = { engine: string; fresh: boolean; options: ModelCatalogOptions; resolve: (value: ModelCatalogRead) => void };
function reader() {
  const calls: Call[] = [];
  const read = (engine: string, _env: NodeJS.ProcessEnv, _cwd: string | undefined, fresh: boolean, options: ModelCatalogOptions) =>
    new Promise<ModelCatalogRead>(resolve => { calls.push({ engine, fresh, options, resolve }); });
  return { calls, read };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "catalog-cache-"));
  // An isolated home: the signature files are this test's own.
  env = { HOME: root, USERPROFILE: root, PATH: "" };
  clock = 1_000_000;
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("serves a fresh answer without starting another read, and coalesces concurrent reads", async () => {
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock);
  const first = cache.get("codex", env, "codex", undefined), second = cache.get("codex", env, "codex", undefined);
  await settle(); expect(calls).toHaveLength(1);
  // Every read bypasses the engine's own short cache; the Hub decides freshness.
  expect(calls[0]!.options).toMatchObject({ reread: true });
  calls[0]!.resolve(answer("gpt-a"));
  expect((await first).choices[1]!.id).toBe("gpt-a"); expect((await second).choices[1]!.id).toBe("gpt-a");
  clock += MODEL_CATALOG_FRESH_MS - 1;
  const again = await cache.get("codex", env, "codex", undefined);
  expect(again).toMatchObject({ choices: [{}, { id: "gpt-a" }] }); expect(again.stale).toBeUndefined();
  expect(calls).toHaveLength(1);
});

it("serves an older answer at once, marked stale, while one background read replaces it", async () => {
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock);
  const pending = cache.get("claude", env, "claude", undefined); await settle(); calls[0]!.resolve(answer("old"));
  const first = await pending;
  clock += MODEL_CATALOG_FRESH_MS + 1;
  const stale = await cache.get("claude", env, "claude", undefined);
  expect(stale).toMatchObject({ stale: true, choices: [{}, { id: "old" }], readAt: first.readAt });
  // A second request while the replacement runs does not start another.
  expect((await cache.get("claude", env, "claude", undefined)).stale).toBe(true);
  expect(calls).toHaveLength(2); expect(calls[1]!.fresh).toBe(false);
  // The follow-up waits for the replacement and returns it.
  const followUp = cache.get("claude", env, "claude", undefined, { after: stale.readAt });
  clock += 10; calls[1]!.resolve(answer("new"));
  expect(await followUp).toMatchObject({ choices: [{}, { id: "new" }] });
  expect((await followUp).stale).toBeUndefined();
  // Past the stale window an old answer is not shown: the caller waits for a read.
  clock += MODEL_CATALOG_STALE_MS + 1;
  const late = cache.get("claude", env, "claude", undefined); await settle();
  expect(calls).toHaveLength(3); calls[2]!.resolve(answer("newest"));
  expect((await late).choices[1]!.id).toBe("newest");
});

it("keeps an earlier answer when a passive replacement goes unanswered, but an explicit reread reports it", async () => {
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock);
  const pending = cache.get("antigravity", env, "agy", undefined); await settle(); calls[0]!.resolve(answer("argon"));
  await pending;
  clock += MODEL_CATALOG_FRESH_MS + 1;
  const stale = await cache.get("antigravity", env, "agy", undefined);
  calls[1]!.resolve(unanswered); await settle();
  // The follow-up returns the earlier answer unmarked, so the client does not loop.
  const followUp = await cache.get("antigravity", env, "agy", undefined, { after: stale.readAt });
  expect(followUp).toMatchObject({ choices: [{}, { id: "argon" }] }); expect(followUp.stale).toBeUndefined();
  expect(calls).toHaveLength(2);
  // The owner's reread is a real read whose result is shown, even unanswered.
  const reread = cache.get("antigravity", env, "agy", undefined, { refresh: true }); await settle();
  expect(calls).toHaveLength(3); expect(calls[2]!.fresh).toBe(true);
  calls[2]!.resolve(unanswered);
  expect(await reread).toMatchObject({ answered: false, choices: [{ id: "" }] });
});

it("retries an unanswered read only after a short wait", async () => {
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock);
  const pending = cache.get("pi", env, "pi", undefined); await settle(); calls[0]!.resolve(unanswered);
  expect((await pending).answered).toBe(false);
  clock += MODEL_CATALOG_RETRY_MS - 1;
  expect((await cache.get("pi", env, "pi", undefined)).answered).toBe(false); expect(calls).toHaveLength(1);
  clock += 2;
  const retried = cache.get("pi", env, "pi", undefined); await settle(); expect(calls).toHaveLength(2);
  calls[1]!.resolve(answer("p/m")); expect((await retried).answered).toBe(true);
});

it("reads again at once when the engine's sign-in or configuration changes", async () => {
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock);
  const pending = cache.get("codex", env, "codex", undefined); await settle(); calls[0]!.resolve(answer("signed-out"));
  await pending;
  await mkdir(path.join(root, ".codex"), { recursive: true });
  await writeFile(path.join(root, ".codex", "auth.json"), "{\"fixture\":true}");
  const changed = cache.get("codex", env, "codex", undefined); await settle();
  expect(calls).toHaveLength(2); calls[1]!.resolve(answer("signed-in"));
  expect((await changed).choices[1]!.id).toBe("signed-in");
  // An engine's settings path is part of the entry too.
  const moved = cache.get("codex", { ...env, CODEX_HOME: path.join(root, "elsewhere") }, "codex", undefined); await settle();
  expect(calls).toHaveLength(3); calls[2]!.resolve(answer("elsewhere")); await moved;
});

it("files an answer under the state its CLI left, so a sign-in refreshed while answering is not read again", async () => {
  await mkdir(path.join(root, ".codex"), { recursive: true });
  await writeFile(path.join(root, ".codex", "auth.json"), "{\"token\":1}");
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock);
  const pending = cache.get("codex", env, "codex", undefined); await settle();
  await writeFile(path.join(root, ".codex", "auth.json"), "{\"token\":2,\"refreshed\":true}");
  calls[0]!.resolve(answer("gpt-a")); await pending;
  expect((await cache.get("codex", env, "codex", undefined)).choices[1]!.id).toBe("gpt-a");
  expect(calls).toHaveLength(1);
});

it("keeps workspaces apart only for the engines that read one, and passes the DeepSeek catalog home", async () => {
  const { calls, read } = reader(), cache = new ModelCatalogCache({ deepseekCatalogHome: path.join(root, "catalog") }, read, () => clock);
  const a = cache.get("claude", env, "claude", path.join(root, "a")); await settle(); calls[0]!.resolve(answer("c"));
  await a; await cache.get("claude", env, "claude", path.join(root, "b"));
  expect(calls).toHaveLength(1);
  const pa = cache.get("pi", env, "pi", path.join(root, "a")), pb = cache.get("pi", env, "pi", path.join(root, "b")); await settle();
  expect(calls).toHaveLength(3);
  calls[1]!.resolve(answer("pa")); calls[2]!.resolve(answer("pb")); await Promise.all([pa, pb]);
  const ds = cache.get("deepseek", env, "dsh", undefined); await settle();
  expect(calls[3]!.options).toEqual({ reread: true, deepseekCatalogHome: path.join(root, "catalog"), deepseekConfigSource: "web" });
  calls[3]!.resolve(answer("d")); await ds;
});

it("joins the oldest in-flight probe after more than 64 distinct keys", async () => {
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read);
  const workspaces = Array.from({ length: 65 }, (_, index) => `/fixture/workspace-${index}`);
  const original = workspaces.map(cwd => cache.get("pi", env, "pi", cwd));
  const same = cache.get("pi", env, "pi", workspaces[0], { refresh: true });
  const probeCount = calls.length;
  for (const call of calls) call.resolve(answer("model"));
  const results = await Promise.all([...original, same]);
  expect(probeCount).toBe(65);
  expect(results.at(-1)?.choices).toEqual(results[0]?.choices);
});

it("joins an in-flight DeepSeek refresh for creation and returns its failure even with a recent ready answer", async () => {
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock);
  const picker = cache.get("deepseek", env, "dsh", root);
  calls[0]!.resolve({ ...answer("web/model"), status: "ready" });
  await picker;

  const refresh = cache.get("deepseek", env, "dsh", root, { refresh: true });
  const create = cache.get("deepseek", env, "dsh", root, { validateDeepSeekCreation: true });
  expect(calls).toHaveLength(2);
  calls[1]!.resolve({ ...unanswered, status: "unavailable" });
  expect(await refresh).toMatchObject({ status: "unavailable" });
  expect(await create).toMatchObject({ status: "unavailable" });
  expect(calls).toHaveLength(2);
});

it("invalidates DeepSeek creation when the source configuration changes during a picker probe", async () => {
  const home = path.join(root, ".dsh"), settings = path.join(home, "settings.yaml");
  await mkdir(home);
  await writeFile(settings, "model: old");
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock);
  const picker = cache.get("deepseek", env, "dsh", root);
  const create = cache.get("deepseek", env, "dsh", root, { validateDeepSeekCreation: true });
  expect(calls).toHaveLength(1);

  await writeFile(settings, "model: updated");
  calls[0]!.resolve({ ...answer("web/old"), status: "ready" });
  expect(await picker).toMatchObject({ status: "unavailable" });
  expect(await create).toMatchObject({ status: "unavailable" });

  const retry = cache.get("deepseek", env, "dsh", root, { validateDeepSeekCreation: true });
  expect(calls).toHaveLength(2);
  expect(calls[1]!.fresh).toBe(true);
  calls[1]!.resolve({ ...answer("web/updated"), status: "ready" });
  expect(await retry).toMatchObject({ choices: [{}, { id: "web/updated" }] });
});

it("checks DeepSeek creation with the requested workspace and executable metadata", async () => {
  const dsh = path.join(root, process.platform === "win32" ? "dsh.exe" : "dsh");
  await writeFile(dsh, "first version", { mode: 0o700 });
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock);
  const initial = cache.get("deepseek", env, dsh, undefined);
  calls[0]!.resolve({ ...answer("web/default"), status: "ready" });
  await initial;

  const workspace = cache.get("deepseek", env, dsh, root, { validateDeepSeekCreation: true });
  calls[1]!.resolve({ ...answer("web/project"), status: "ready" });
  expect(await workspace).toMatchObject({ choices: [{}, { id: "web/project" }] });

  await writeFile(dsh, "updated version");
  const updated = cache.get("deepseek", env, dsh, root, { validateDeepSeekCreation: true });
  calls[2]!.resolve({ ...answer("web/updated"), status: "ready" });
  expect(await updated).toMatchObject({ choices: [{}, { id: "web/updated" }] });
});

it("lets an opted-in cold read use the longer budget while a legacy waiter keeps its deadline", async () => {
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock);
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  try {
    const picker = cache.get("deepseek", env, "dsh", root, { interactiveDeepSeek: true });
    expect(calls[0]?.options.interactiveDeepSeek).toBe(true);
    const legacy = cache.get("deepseek", env, "dsh", root);
    const legacyRefresh = cache.get("deepseek", env, "dsh", root, { refresh: true });
    expect(timeout.mock.calls).toEqual([[7000], [12_000]]);
    deadline.abort();
    await expect(legacy).resolves.toMatchObject({ status: "unavailable", failureReason: "timeout" });
    await expect(legacyRefresh).resolves.toMatchObject({ status: "unavailable", failureReason: "timeout" });
    expect(calls).toHaveLength(1);

    calls[0]!.resolve({ ...answer("web/model"), status: "ready" });
    await expect(picker).resolves.toMatchObject({ status: "ready" });
    await expect(cache.get("deepseek", env, "dsh", root)).resolves.toMatchObject({ status: "ready" });

    clock += MODEL_CATALOG_FRESH_MS + 1;
    const stale = await cache.get("deepseek", env, "dsh", root, { interactiveDeepSeek: true });
    expect(stale.stale).toBe(true);
    expect(calls[1]?.options).not.toHaveProperty("interactiveDeepSeek");
    calls[1]!.resolve(unanswered);
    await settle();
  } finally { timeout.mockRestore(); }
});

it("fences a DeepSeek creation stamp after another refresh replaces its read", async () => {
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock);
  const pending = cache.get("deepseek", env, "dsh", root, { validateDeepSeekCreation: true });
  calls[0]!.resolve({ ...answer("web/model"), status: "ready" });
  const stamp = await pending;
  await expect(cache.isCurrentDeepSeekCreation(stamp, env, "dsh", root)).resolves.toBe(true);
  const refresh = cache.get("deepseek", env, "dsh", root, { refresh: true });
  await expect(cache.isCurrentDeepSeekCreation(stamp, env, "dsh", root)).resolves.toBe(false);
  calls[1]!.resolve({ ...answer("web/other-model"), status: "ready" });
  await refresh;
  await expect(cache.isCurrentDeepSeekCreation(stamp, env, "dsh", root)).resolves.toBe(false);
});

it("shares a successful short probe with opted-in callers without rerunning discovery", async () => {
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock, "win32");
  const passive = cache.get("deepseek", env, "dsh", root);
  const modern = cache.get("deepseek", env, "dsh", root, { refresh: true, interactiveDeepSeek: true });
  calls[0]!.resolve({ ...answer("web/model"), status: "ready" });
  await expect(passive).resolves.toMatchObject({ status: "ready" });
  await expect(modern).resolves.toMatchObject({ status: "ready" });
  expect(calls).toHaveLength(1);
});

it.each(["darwin", "win32", "linux"] as const)("upgrades a short timeout once on %s and shares the long probe", async platform => {
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock, platform);
  const passive = cache.get("deepseek", env, "dsh", root);
  const guard = Promise.withResolvers<void>();
  const joined = cache.get("deepseek", env, "dsh", root, {
    refresh: true, interactiveDeepSeek: true, beforeDeepSeekRetry: () => guard.promise,
  });
  calls[0]!.resolve({ ...unanswered, status: "unavailable", failureReason: "timeout" });
  await expect(passive).resolves.toMatchObject({ failureReason: "timeout" });
  // Open a second picker after the short timeout has already been cached.
  const later = cache.get("deepseek", env, "dsh", root, { interactiveDeepSeek: true });
  await settle();
  expect(calls).toHaveLength(2);
  expect(calls[1]!.options.interactiveDeepSeek).toBe(true);
  const create = cache.get("deepseek", env, "dsh", root, { validateDeepSeekCreation: true, interactiveDeepSeek: true });
  calls[1]!.resolve({ ...answer("web/model"), status: "ready" });
  await expect(later).resolves.toMatchObject({ status: "ready" });
  const creation = await create;
  expect(creation.status).toBe("ready");
  await expect(cache.isCurrentDeepSeekCreation(creation, env, "dsh", root)).resolves.toBe(true);
  guard.resolve();
  await expect(joined).resolves.toMatchObject({ status: "ready" });
  expect(calls).toHaveLength(2);
});

it.each(["provider_failure", "authorization", "changed configuration", "long timeout"] as const)(
  "does not start an unnecessary replacement after %s", async reason => {
    const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock, "win32");
    const home = path.join(root, ".dsh");
    await mkdir(home);
    const passive = cache.get("deepseek", env, "dsh", root, { interactiveDeepSeek: reason === "long timeout" });
    const modern = cache.get("deepseek", env, "dsh", root, {
      refresh: true, interactiveDeepSeek: true,
      beforeDeepSeekRetry: async () => {
        if (reason === "authorization") throw new Error("device_revoked");
        if (reason === "changed configuration") await writeFile(path.join(home, "settings.yaml"), "model: changed");
      },
    });
    calls[0]!.resolve({ ...unanswered, status: "unavailable", failureReason: reason === "provider_failure" ? "provider_failure" : "timeout" });
    await passive;
    if (reason === "authorization") await expect(modern).rejects.toThrow("device_revoked");
    else await expect(modern).resolves.toMatchObject({ status: "unavailable" });
    expect(calls).toHaveLength(1);
  },
);

it("tracks OpenCode auth.json under XDG_DATA_HOME and Windows LOCALAPPDATA for immediate cache invalidation", async () => {
  const xdgData = path.join(root, "xdg-data");
  const localAppData = path.join(root, "AppData", "Local");
  const xdgEnv = { ...env, XDG_DATA_HOME: xdgData };
  expect(engineStateFiles("opencode", xdgEnv, root, "web", undefined, "linux")).toContain(
    path.join(xdgData, "opencode", "auth.json"),
  );
  const winEnv = { ...env, LOCALAPPDATA: localAppData };
  expect(engineStateFiles("opencode", winEnv, root, "web", undefined, "win32")).toContain(
    path.join(localAppData, "opencode", "auth.json"),
  );
  // Windows default fallback without explicit LOCALAPPDATA also includes AppData/Local/opencode/auth.json.
  expect(engineStateFiles("opencode", env, root, "web", undefined, "win32")).toContain(
    path.join(root, "AppData", "Local", "opencode", "auth.json"),
  );

  // Cache invalidates immediately when XDG_DATA_HOME/opencode/auth.json is written.
  const { calls, read } = reader(), cache = new ModelCatalogCache({}, read, () => clock, "linux");
  const first = cache.get("opencode", xdgEnv, "opencode", root);
  await settle();
  calls[0]!.resolve(answer("openai/gpt-5.4"));
  await first;
  await mkdir(path.join(xdgData, "opencode"), { recursive: true });
  await writeFile(path.join(xdgData, "opencode", "auth.json"), "{\"fixture\":1}");
  const afterXdg = cache.get("opencode", xdgEnv, "opencode", root);
  await settle();
  expect(calls).toHaveLength(2);
  calls[1]!.resolve(answer("anthropic/claude-opus-4-6"));
  expect((await afterXdg).choices[1]!.id).toBe("anthropic/claude-opus-4-6");

  // Cache invalidates immediately when LOCALAPPDATA/opencode/auth.json is written on Windows.
  const winCache = new ModelCatalogCache({}, read, () => clock, "win32");
  const winFirst = winCache.get("opencode", winEnv, "opencode", root);
  await settle();
  calls[2]!.resolve(answer("openai/gpt-5.4"));
  await winFirst;
  await mkdir(path.join(localAppData, "opencode"), { recursive: true });
  await writeFile(path.join(localAppData, "opencode", "auth.json"), "{\"fixture\":2}");
  const afterWin = winCache.get("opencode", winEnv, "opencode", root);
  await settle();
  expect(calls).toHaveLength(4);
  calls[3]!.resolve(answer("anthropic/claude-sonnet-4-6"));
  expect((await afterWin).choices[1]!.id).toBe("anthropic/claude-sonnet-4-6");
});
