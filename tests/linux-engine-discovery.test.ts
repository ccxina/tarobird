import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverEngineDirectories } from "../src/host-cli/engine-discovery.js";
import { hostProcessEnvironment } from "../src/host-cli/environment.js";
import { resolveEngineExecutable } from "../src/runtime/engine-process.js";
import { resolvePiExecutable } from "../src/runtime/pi-executable.js";
import { enginePlatformSupport } from "../src/runtime/engine-platform-support.js";
import { hostEngineEnvironment, resolveDiscoveredEngines } from "../src/runtime/host-engine-settings.js";
import { unavailableEngines } from "../client/src/new-bot-hints.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function makeTempHome() {
  const home = await mkdtemp(path.join(os.tmpdir(), "linux-engine-discovery-"));
  roots.push(home);
  return home;
}

async function makeExe(root: string, relative: string) {
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, "#!/bin/sh\necho ok\n");
  await chmod(target, 0o755);
  return target;
}

describe("Linux engine CLI discovery & platform support (#753)", () => {
  it("discovers ~/.local/bin, npm/pnpm/yarn global dirs, engine homes, linuxbrew, and snap dirs on Linux", () => {
    const existing = new Set([
      "/home/tester/.local/bin",
      "/home/tester/custom-npm/bin",
      "/home/tester/.npm-global/bin",
      "/home/tester/.local/share/pnpm",
      "/home/tester/.yarn/bin",
      "/home/tester/.claude/local",
      "/home/tester/.kimi-code/bin",
      "/home/tester/.dsh/bin",
      "/home/tester/.omp/bin",
      "/home/tester/.opencode/bin",
      path.posix.join("/", "home", "linuxbrew", ".linuxbrew", "bin"),
      "/usr/local/bin",
      "/snap/bin",
      "/var/lib/snapd/snap/bin",
    ]);
    const dirs = discoverEngineDirectories(
      "/home/tester",
      { NPM_CONFIG_PREFIX: "/home/tester/custom-npm", XDG_DATA_HOME: "/home/tester/.local/share" },
      "linux",
      dir => existing.has(dir),
    );
    for (const dir of existing) {
      expect(dirs).toContain(dir);
    }
    // Deduplicates identical dirs when env vars point to the same path.
    const duped = discoverEngineDirectories(
      "/home/tester",
      { NPM_CONFIG_PREFIX: "/home/tester/.local", PNPM_HOME: "/home/tester/.local/bin" },
      "linux",
      dir => dir === "/home/tester/.local/bin",
    );
    expect(duped).toEqual(["/home/tester/.local/bin"]);
  });

  it.runIf(process.platform !== "win32")("resolves all built-in engine CLIs across ~/.local/bin, npm global, and engine dirs under minimal Linux PATH", async () => {
    const home = await makeTempHome();
    const stateDir = path.join(home, "state");
    await mkdir(stateDir, { recursive: true });
    const claude = await makeExe(home, ".local/bin/claude");
    const agy = await makeExe(home, ".local/bin/agy");
    const codex = await makeExe(home, ".npm-global/bin/codex");
    const kimi = await makeExe(home, ".kimi-code/bin/kimi");
    const dsh = await makeExe(home, ".dsh/bin/dsh");
    const pi = await makeExe(home, ".pi/agent/bin/pi");
    const omp = await makeExe(home, ".omp/bin/omp");
    const opencode = await makeExe(home, ".opencode/bin/opencode");

    const baseEnv = { HOME: home, PATH: "/usr/bin:/bin" };
    const env = hostEngineEnvironment(stateDir, baseEnv, { format: 1, revision: "default", paths: {}, receipts: [] }, {
      skipDiscoveryCache: true,
      platform: "linux",
    });

    expect(resolveEngineExecutable("claude", env, "linux")).toBe(claude);
    expect(resolveEngineExecutable("agy", env, "linux")).toBe(agy);
    expect(resolveEngineExecutable("codex", env, "linux")).toBe(codex);
    expect(resolveEngineExecutable("kimi", env, "linux")).toBe(kimi);
    expect(resolveEngineExecutable("dsh", env, "linux")).toBe(dsh);
    expect(resolvePiExecutable(env, "linux")).toBe(pi);
    expect(resolveEngineExecutable("omp", env, "linux")).toBe(omp);
    expect(resolveEngineExecutable("opencode", env, "linux")).toBe(opencode);

    // Explicit PATH entry still takes precedence over discovered fallback directories.
    const preferredCodex = await makeExe(home, "override/bin/codex");
    const withOverride = hostEngineEnvironment(
      stateDir,
      { HOME: home, PATH: `${path.dirname(preferredCodex)}:/usr/bin:/bin` },
      { format: 1, revision: "default", paths: {}, receipts: [] },
      { skipDiscoveryCache: true, platform: "linux" },
    );
    expect(resolveEngineExecutable("codex", withOverride, "linux")).toBe(preferredCodex);
    expect(hostProcessEnvironment({ home, platform: "linux", env: { HOME: home, PATH: "/usr/bin:/bin" } }).PATH).toContain(path.join(home, ".local/bin"));
  });

  it("reports supported engines on Linux and marks unsupported host platforms explicitly in discovery and UI hints", async () => {
    for (const id of ["codex", "claude", "antigravity", "kimi", "deepseek", "pi", "omp", "opencode"] as const) {
      expect(enginePlatformSupport(id, "linux")).toEqual({ supported: true });
      expect(enginePlatformSupport(id, "freebsd")).toEqual({ supported: false, reason: "unsupported_host_platform" });
    }

    const home = await makeTempHome();
    const stateDir = path.join(home, "state");
    await mkdir(stateDir, { recursive: true });
    const resolved = resolveDiscoveredEngines({
      directory: stateDir,
      base: { HOME: home, PATH: "/usr/bin:/bin" },
      settings: { format: 1, revision: "default", paths: {}, receipts: [] },
      cache: { format: 1, paths: {}, searchDirs: [] },
      probe: { at: Date.now(), shell: { ok: false, status: "skipped", pathDirs: [], resolvedCommands: {} }, packageManagerDirs: [], windowsRegistryDirs: [] },
      platform: "freebsd",
    });
    expect(resolved.engines.every(engine => engine.available === false && engine.platformUnsupported === true)).toBe(true);

    const summary = unavailableEngines({
      engines: [
        { id: "codex", available: true, models: [], defaultModel: "", defaultEffort: "" },
        { id: "claude", available: false, models: [], defaultModel: "", defaultEffort: "" },
        { id: "antigravity", available: false, platformUnsupported: true, models: [], defaultModel: "", defaultEffort: "" },
      ],
    });
    expect(summary.allUnavailable).toBe(false);
    expect(summary.partialUnavailable).toBe(true);
    expect(summary.unavailableIds).toEqual(["claude"]);
    expect(summary.unsupportedIds).toEqual(["antigravity"]);
    expect(summary.unsupportedLabels).toEqual(["Antigravity"]);
  });
});
