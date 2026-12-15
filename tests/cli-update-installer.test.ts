import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { cliInstallRequestSchema, cliInstallResultSchema, type CliInstallRequest } from "../src/client-protocol/cli-updates.js";
import type { EngineSettingsState } from "../src/client-protocol/engine-settings.js";
import { CliUpdateInstaller, runCliInstall } from "../src/hub/cli-update-installer.js";
import { CliUpdateChecker } from "../src/hub/cli-updates.js";
import { HubError } from "../src/hub/errors.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli update test "));
  roots.push(root);
  const file = path.join(root, process.platform === "win32" ? "codex.cmd" : "codex");
  await writeFile(file, "1.0.0");
  const row = { id: "codex" as const, available: true, executable: file, command: "codex", override: null, source: "auto" as const };
  const state: EngineSettingsState = { revision: "1", receipt: null, platform: process.platform,
    searchPaths: [], engines: [row] };
  const settings = { status: () => state, environment: () => ({...process.env, NODE_OPTIONS: "--bad-flag", TEST_PRIVATE_HOST_VALUE: "private"}), refresh: vi.fn(async () => {}) };
  const publish = vi.fn(async () => "2.0.0");
  const checker = new CliUpdateChecker(settings, async target => readFile(target, "utf8"), publish);
  const plan = vi.fn(async () => ({
    kind: "fixture", file: process.execPath, args: ["-e",
      'if (process.env.TEST_PRIVATE_HOST_VALUE || process.env.NODE_OPTIONS) process.exit(2);require("node:fs").writeFileSync(process.argv[1], "2.0.0");', file],
  }));
  const run = vi.fn(runCliInstall);
  const installer = new CliUpdateInstaller(settings, checker, plan, run);
  const list = await installer.list(false);
  const first = list.updates[0]!;
  const request = cliInstallRequestSchema.parse({engine:first.engine, installed:first.installed, latest:first.latest, installId:first.installId});
  return { root, file, row, settings, publish, checker, installer, list, request, plan, run };
}

it("requires a click, checks the actual installed version, and refreshes even inside the manual cooldown", async () => {
  const f = await fixture();
  expect(JSON.stringify(f.list)).not.toContain(f.root);
  expect(f.list.updates[0]?.canInstall).toBe(true);
  expect((await f.checker.check(true)).updates[0]).toEqual({engine:"codex", installed:"1.0.0",latest:"2.0.0"});
  expect(f.run).not.toHaveBeenCalled();
  const authorize = vi.fn(async () => {});
  const result = await f.installer.install(f.request, authorize);
  expect(cliInstallResultSchema.parse(result)).toEqual({engine:"codex",installed:"2.0.0"});
  expect(authorize).toHaveBeenCalledOnce();
  expect(await readFile(f.file, "utf8")).toBe("2.0.0");
  expect((await f.installer.list(true)).updates).toEqual([]);
  await expect(f.installer.install(f.request, authorize)).rejects.toThrow("cli_update_changed");
  expect(f.run).toHaveBeenCalledOnce();
});
it("accepts no package, URL, executable path or arbitrary flags from the caller", async () => {
  const f = await fixture();
  for (const field of ["args","package","url","file","env"]) expect(cliInstallRequestSchema.safeParse({...f.request,[field]:"unexpected"}).success).toBe(false);
  for (const altered of [{latest:"2.0.1"},{engine:"claude"},{installId:"unrecognized"}]) {
    await expect(f.installer.install({...f.request,...altered} as CliInstallRequest, async () => {})).rejects.toThrow("cli_update_changed");
  }
  expect(f.run).not.toHaveBeenCalled();
});
it("rechecks the feed and installation before authorizing a write", async () => {
  const f = await fixture();
  f.publish.mockResolvedValueOnce("2.1.0");
  await expect(f.installer.install(f.request, async () => {})).rejects.toThrow("cli_update_changed");
  await writeFile(f.file,"1.0.1");
  await expect(f.installer.install(f.request, async () => {})).rejects.toThrow("cli_update_changed");
  f.row.executable = path.join(f.root, "another");
  await writeFile(f.row.executable,"1.0.0");
  await expect(f.installer.install(f.request, async () => {})).rejects.toThrow("cli_update_changed");
  expect(f.run).not.toHaveBeenCalled();
});
it("refuses a stale session and never queues a second install", async () => {
  const f = await fixture();
  const deny = async () => { throw new HubError("owner_required", 403); };
  const pending = f.installer.install(f.request, deny);
  expect(() => f.installer.install(f.request, async () => {})).toThrow("cli_update_busy");
  await expect(pending).rejects.toThrow("owner_required");
  expect(f.run).not.toHaveBeenCalled();
});
it("does not treat a successful exit as proof or return command errors to clients", async () => {
  const f = await fixture();
  f.run.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("sensitive log"));
  for(let i=0;i<2;i++) await expect(f.installer.install(f.request, async () => {})).rejects.toMatchObject({message:"cli_update_failed"});
  const unavailable = new CliUpdateInstaller(f.settings, f.checker, async () => undefined, f.run);
  expect((await unavailable.list(false)).updates[0]).toEqual({engine:"codex",installed:"1.0.0",latest:"2.0.0",canInstall:false});
  await expect(unavailable.install(f.request, async () => {})).rejects.toThrow("cli_update_unsupported");
  expect(f.run).toHaveBeenCalledTimes(2);
});
it("drains a cancelled installer before closing the Host", async () => {
  const f = await fixture();
  let signalStarted!: () => void;
  const started = new Promise<void>(resolve => { signalStarted = resolve; });
  f.run.mockImplementationOnce(async (_, __, signal) => new Promise((_, reject) => {
    signalStarted(); signal.addEventListener("abort", () => reject(new Error("stopped")), {once:true});
  }));
  const pending = f.installer.install(f.request, async () => {});
  await started;
  await f.installer.close();
  await expect(pending).rejects.toThrow("cli_update_timeout");
  expect(() => f.installer.install(f.request, async () => {})).toThrow("cli_update_busy");
});

it.skipIf(process.platform === "win32")("lets a native updater find its own launcher without importing the caller's PATH", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli native bin "));
  roots.push(root);
  const file = path.join(root, "omp");
  await writeFile(file, [
    "#!/bin/sh", "set -eu",
    '[ "$(command -v omp)" = "$0" ]',
    '[ "$(command -v sh)" = "/usr/bin/sh" ] || [ "$(command -v sh)" = "/bin/sh" ]',
    'case "$PATH" in *unexpected*|*/opt/homebrew/bin*|*/usr/local/bin*) exit 8 ;; esac',
    '[ -z "${NODE_OPTIONS:-}" ]',
    '[ -z "${CODEX_NON_INTERACTIVE:-}" ]',
  ].join("\n"), { mode: 0o755 });
  await writeFile(path.join(root, "sh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await runCliInstall({ file, args: ["update"], kind: "native" }, { PATH: "unexpected", NODE_OPTIONS: "private" },
    AbortSignal.timeout(5000), os.tmpdir());
});

it.skipIf(process.platform === "win32")("disables interactive setup for standalone Codex", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli codex bin "));
  roots.push(root);
  const file = path.join(root, "codex");
  await writeFile(file, '#!/bin/sh\n[ "$CODEX_NON_INTERACTIVE" = 1 ]\n', { mode: 0o755 });
  await runCliInstall({ file, args: ["update"], kind: "native" }, { CODEX_NON_INTERACTIVE: "0" },
    AbortSignal.timeout(5000), os.tmpdir());
});

it("rejects an installation that stops being managed while the owner check yields", async () => {
  const f = await fixture();
  await expect(f.installer.install(f.request, async () => {
    f.plan.mockImplementation(async () => ({ kind: "different", file: process.execPath, args: [] }));
  })).rejects.toThrow("cli_update_changed");
  expect(f.run).not.toHaveBeenCalled();
});
