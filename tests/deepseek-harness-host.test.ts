import { lstat, mkdtemp, mkdir, readFile, readlink, rename, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createDeepSeekHarnessProtocolOptions,
  DeepSeekHarnessHost,
  DeepSeekHarnessStartupTimeoutError,
  prepareDeepSeekHarnessHome,
  type DeepSeekHarnessChildProcess,
  type SpawnDeepSeekHarness,
} from "../src/codex/deepseek-harness-host.js";
import { renderCoreUserFacingError, renderedEngineFailure } from "../src/core/errors.js";
import type {
  DeepSeekHarnessProtocolHandlers,
  DeepSeekHarnessServerRequest,
} from "../src/codex/deepseek-harness-protocol.js";
import { removeTempRoot } from "./helpers/temp-files.js";

vi.mock("../src/codex/deepseek-office-fonts.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/codex/deepseek-office-fonts.js")>(),
  readDeepSeekOfficeConfig: vi.fn(async () => "[]"),
}));

const roots: string[] = [];

const SEARCH_PLUGIN_NAME = "deepseek-harness-web-search-plugin";
const LEGACY_SEARCH_PLUGIN_NAME = "tarocub-deepseek-harness-plugin";

async function installSearchPlugin(
  sharedHome: string,
  manifest: Record<string, unknown>,
  options: {
    packageName?: string;
    createEntrypoint?: boolean;
    createPatch?: boolean;
    patchContents?: string;
  } = {},
): Promise<void> {
  const packageName = options.packageName ?? SEARCH_PLUGIN_NAME;
  const packageRoot = path.join(
    sharedHome,
    "profiles",
    "web",
    "node_modules",
    packageName,
  );
  await mkdir(path.join(packageRoot, "dist"), { recursive: true });
  await writeFile(
    path.join(packageRoot, "package.json"),
    `${JSON.stringify({
      name: packageName,
      dsh: { bundle: { patch: "./cordis.patch.yml" } },
      ...manifest,
    }, null, 2)}\n`,
    "utf8",
  );
  if (options.createEntrypoint !== false) {
    await writeFile(path.join(packageRoot, "dist", "search-mcp.js"), "export {};\n", "utf8");
  }
  if (options.createPatch !== false) {
    await writeFile(
      path.join(packageRoot, "cordis.patch.yml"),
      options.patchContents ?? [
        "- insert:",
        "    - id: mcp-cctb-search",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config:",
        "        serverName: cctb_search",
        "        args:",
        "          - ./dist/search-mcp.js",
        "",
      ].join("\n"),
      "utf8",
    );
  }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeTempRoot(root)));
});

describe("prepareDeepSeekHarnessHome", () => {
  it("adds Mac Office defaults only after composing the private home and preserves shared files", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-office-home-")); roots.push(root);
      const sharedHome = path.join(root, "shared"), stateDir = path.join(root, "instance");
      await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
      await writeFile(path.join(sharedHome, ".credentials.yaml"), "fixture: synthetic\n");
      const sharedPatch = "- id: office-kit\n  config:\n    timeoutMs: 19000\n";
      await writeFile(path.join(sharedHome, "cordis.patch.yml"), sharedPatch);
      const readOfficeConfig = vi.fn(async (home: string) => {
        expect(home).toBe(path.join(stateDir, "dsh-home"));
        const existing = await readFile(path.join(home, "cordis.patch.yml"), "utf8");
        expect(existing).toContain(sharedPatch.trim());
        expect(existing).not.toContain("fontDirectories");
        return "- id: office-kit\n  name: '@deepseek-ai/dsh-office-kit'\n  config:\n    timeoutMs: 19000\n    maxReaders: 3\n    outputDirectory: !!js dshHomePath('office-kit', 'custom')\n";
      });
      const prepared = await prepareDeepSeekHarnessHome({ sharedHome, stateDir, readOfficeConfig });
      const patch = await readFile(prepared.patchPath, "utf8");
      expect(readOfficeConfig).toHaveBeenCalledTimes(1);
      expect(prepared.officeToolTimeoutMs).toBe(600_000);
      expect(patch).toContain("fontDirectories:");
      expect(patch).toContain("maxReaders: 3");
      expect(patch).toContain("timeoutMs: 19000");
      expect(patch).toContain("!!js");
      expect(patch).not.toMatch(/Group Containers|FontCache/);
      expect((await lstat(prepared.patchPath)).mode & 0o777).toBe(0o600);
      expect(await readFile(path.join(sharedHome, "cordis.patch.yml"), "utf8")).toBe(sharedPatch);
      // Rebuilding the home must not feed our previous override back into the dump.
      await prepareDeepSeekHarnessHome({ sharedHome, stateDir, readOfficeConfig });
      expect((await readFile(prepared.patchPath, "utf8")).match(/fontDirectories:/g)).toHaveLength(1);
    } finally { Object.defineProperty(process, "platform", platform); }
  });

  it.each(["win32", "linux"])("does not inspect or patch Office fonts on %s", async (value) => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value });
    try {
      const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-office-other-")); roots.push(root);
      const sharedHome = path.join(root, "shared");
      await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
      await writeFile(path.join(sharedHome, ".credentials.yaml"), "fixture: synthetic\n");
      const readOfficeConfig = vi.fn(async () => { throw new Error("must not run"); });
      const prepared = await prepareDeepSeekHarnessHome({ sharedHome, stateDir: path.join(root, "instance"), readOfficeConfig });
      expect(readOfficeConfig).not.toHaveBeenCalled();
      expect(prepared.officeToolTimeoutMs).toBeNull();
      expect(await readFile(prepared.patchPath, "utf8")).not.toContain("fontDirectories");
    } finally { Object.defineProperty(process, "platform", platform); }
  });

  it("retains existing settings and reports only sanitized config inspection failure", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-office-failure-")); roots.push(root);
      const sharedHome = path.join(root, "shared");
      await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
      await writeFile(path.join(sharedHome, ".credentials.yaml"), "fixture: synthetic\n");
      const onDiagnostic = vi.fn();
      const prepared = await prepareDeepSeekHarnessHome({ sharedHome, stateDir: path.join(root, "instance"), onDiagnostic,
        readOfficeConfig: async () => { throw new Error("PRIVATE_CONFIG_SENTINEL"); } });
      expect(prepared.officeToolTimeoutMs).toBe(600_000);
      expect(onDiagnostic).toHaveBeenCalledWith("DeepSeek Office font defaults could not be inspected; existing Office settings were retained.");
      expect(await readFile(prepared.patchPath, "utf8")).not.toMatch(/fontDirectories|PRIVATE_CONFIG_SENTINEL/);
    } finally { Object.defineProperty(process, "platform", platform); }
  });

  it("isolates mutable settings and the profile while linking shared credentials", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-home-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    const instructionsPath = path.join(root, "agent.md");
    await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
    await writeFile(path.join(sharedHome, "profiles", "web", "package.json"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, "settings.yaml"), "theme: dark\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "secret: never-copy-me\n", "utf8");
    await writeFile(instructionsPath, "Persistent bot instructions\n", "utf8");

    const prepared = await prepareDeepSeekHarnessHome({
      sharedHome,
      stateDir,
      instructionsPath,
      appPluginPath: "/Applications/Taro Cub/deepseek-app-plugin.js",
    });

    expect(prepared.home).toBe(path.join(stateDir, "dsh-home"));
    expect(await readFile(prepared.patchPath, "utf8")).toContain('name: "/Applications/Taro Cub/deepseek-app-plugin.js"');
    await expect(lstat(path.join(sharedHome, "cordis.patch.yml"))).rejects.toMatchObject({ code: "ENOENT" });
    for (const name of [".credentials.yaml", "AGENTS.md"]) {
      expect((await lstat(path.join(prepared.home, name))).isSymbolicLink()).toBe(true);
    }
    expect((await lstat(path.join(prepared.home, "settings.yaml"))).isSymbolicLink()).toBe(false);
    expect(await readFile(path.join(prepared.home, "settings.yaml"), "utf8")).toBe("theme: dark\n");
    expect((await lstat(path.join(prepared.home, "profiles", "web"))).isDirectory()).toBe(true);
    expect((await lstat(path.join(prepared.home, "profiles", "web", "package.json"))).isFile()).toBe(true);
    expect(await readlink(path.join(prepared.home, ".credentials.yaml"))).toBe(
      path.join(sharedHome, ".credentials.yaml"),
    );
    expect(await readlink(path.join(prepared.home, "AGENTS.md"))).toBe(instructionsPath);
    expect(await readFile(path.join(prepared.home, ".credentials.yaml"), "utf8")).toBe(
      "secret: never-copy-me\n",
    );

    await writeFile(path.join(prepared.home, "settings.yaml"), "model: bot-only\n", "utf8");
    await writeFile(path.join(sharedHome, "settings.yaml"), "theme: light\n", "utf8");
    await prepareDeepSeekHarnessHome({ sharedHome, stateDir, instructionsPath });

    expect(await readFile(path.join(prepared.home, "settings.yaml"), "utf8")).toBe("theme: light\n");
    expect(await readFile(path.join(sharedHome, "settings.yaml"), "utf8")).toBe("theme: light\n");
  });

  it("switches configuration homes while retaining only the Bot's sessions and attachments", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-private-sources-")); roots.push(root);
    const stateDir = path.join(root, "bot");
    const web = path.join(root, "web"), desktop = path.join(root, "desktop");
    for (const [sharedHome, source] of [[web, "web"], [desktop, "desktop"]]) {
      const profile = path.join(sharedHome!, "profiles", source!);
      const plugin = path.join(profile, "node_modules", `${source}-plugin`);
      await mkdir(plugin, { recursive: true });
      await writeFile(path.join(plugin, "index.js"), `// ${source} plugin`);
      await writeFile(path.join(profile, "package.json"), JSON.stringify({ dsh: { profile: { bundles: ["@deepseek-ai/dsh-web-app"] } } }));
      await writeFile(path.join(profile, "cordis.patch.yml"), `# ${source} provider\n[]\n`);
      await writeFile(path.join(sharedHome!, ".credentials.yaml"), `${source} credentials`);
      await mkdir(path.join(sharedHome!, "sessions"));
      await writeFile(path.join(sharedHome!, "sessions", "native-only"), source!);
    }
    const legacy = await prepareDeepSeekHarnessHome({ sharedHome: web, stateDir });
    for (const name of ["sessions", "attachments", "storages"]) await mkdir(path.join(legacy.home, name), { recursive: true });
    await writeFile(path.join(legacy.home, "sessions", "existing"), "bot history");
    await writeFile(path.join(legacy.home, "attachments", "existing"), "bot attachment");
    await writeFile(path.join(legacy.home, "storages", "provider-cache"), "web cache");
    const switched = await prepareDeepSeekHarnessHome({ sharedHome: desktop, stateDir, source: "desktop" });
    expect(await readFile(path.join(switched.home, "sessions", "existing"), "utf8")).toBe("bot history");
    expect(await readFile(path.join(switched.home, "attachments", "existing"), "utf8")).toBe("bot attachment");
    await expect(lstat(path.join(switched.home, "sessions", "native-only"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(path.join(switched.home, "storages", "provider-cache"))).rejects.toMatchObject({ code: "ENOENT" });
    const runtimeProfile = path.join(switched.home, "profiles", "web");
    expect(await readFile(path.join(runtimeProfile, "cordis.patch.yml"), "utf8")).toContain("desktop provider");
    expect(await readFile(path.join(runtimeProfile, "node_modules", "desktop-plugin", "index.js"), "utf8")).toBe("// desktop plugin");
    await expect(lstat(path.join(runtimeProfile, "node_modules", "web-plugin"))).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(path.join(switched.home, "sessions", "new"), "desktop turn");
    await writeFile(path.join(switched.home, ".credentials.yaml"), "private change");
    expect(await readFile(path.join(desktop, ".credentials.yaml"), "utf8")).toBe("desktop credentials");
    expect(await readFile(path.join(legacy.home, "sessions", "new"), "utf8")).toBe("desktop turn");
    const restarted = await prepareDeepSeekHarnessHome({ sharedHome: desktop, stateDir, source: "desktop" });
    expect(restarted.home).toBe(switched.home);
    expect(await readFile(path.join(restarted.home, ".credentials.yaml"), "utf8")).toBe("desktop credentials");
    const second = await prepareDeepSeekHarnessHome({ sharedHome: desktop, stateDir: path.join(root, "other-bot"), source: "desktop" });
    await expect(lstat(path.join(second.home, "sessions", "new"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.platform === "win32")("keeps a running Web home's link current across an atomic shared credential replacement", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-web-credential-replacement-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "bot");
    const sharedCredentials = path.join(sharedHome, ".credentials.yaml");
    await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
    await writeFile(sharedCredentials, "original fixture\n");
    const options = { sharedHome, stateDir, source: "web" as const };
    const { home } = await prepareDeepSeekHarnessHome(options);
    const botCredentials = path.join(home, ".credentials.yaml");

    const sharedReplacement = path.join(sharedHome, "replacement.yaml");
    await writeFile(sharedReplacement, "shared replacement fixture\n");
    await rename(sharedReplacement, sharedCredentials);
    expect(await readFile(botCredentials, "utf8")).toBe("shared replacement fixture\n");

    const botReplacement = path.join(home, "replacement.yaml");
    await writeFile(botReplacement, "bot replacement fixture\n");
    await rename(botReplacement, botCredentials);
    expect(await readFile(sharedCredentials, "utf8")).toBe("shared replacement fixture\n");
    await prepareDeepSeekHarnessHome(options);
    expect(await readlink(botCredentials)).toBe(sharedCredentials);
    expect(await readFile(botCredentials, "utf8")).toBe("shared replacement fixture\n");
  });

  it("starts without a shared settings.yaml and still links credentials (current dsh never writes it)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-no-settings-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "secret: fixture\n", "utf8");
    await writeFile(path.join(sharedHome, "settings.yaml.imported"), "theme: dark\n", "utf8");

    const prepared = await prepareDeepSeekHarnessHome({ sharedHome, stateDir });

    expect((await lstat(path.join(prepared.home, "profiles", "web"))).isDirectory()).toBe(true);
    expect(await readlink(path.join(prepared.home, ".credentials.yaml"))).toBe(path.join(sharedHome, ".credentials.yaml"));
    await expect(lstat(path.join(prepared.home, "settings.yaml"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(path.join(sharedHome, "settings.yaml"))).rejects.toMatchObject({ code: "ENOENT" });

    // A private copy from a generation when the shared file existed is not kept.
    await writeFile(path.join(prepared.home, "settings.yaml"), "model: stale\n", "utf8");
    await prepareDeepSeekHarnessHome({ sharedHome, stateDir });
    await expect(lstat(path.join(prepared.home, "settings.yaml"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("starts without a shared settings.yaml on Windows, copying credentials", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-no-settings-win-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "secret: fixture\n", "utf8");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      const prepared = await prepareDeepSeekHarnessHome({ sharedHome, stateDir });
      const credentials = path.join(prepared.home, ".credentials.yaml");
      expect((await lstat(credentials)).isSymbolicLink()).toBe(false);
      expect(await readFile(credentials, "utf8")).toBe("secret: fixture\n");
      await expect(lstat(path.join(prepared.home, "settings.yaml"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("still requires the shared credentials", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-no-credentials-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
    await expect(prepareDeepSeekHarnessHome({ sharedHome, stateDir: path.join(root, "instance") }))
      .rejects.toThrow(`DeepSeek Harness shared file is missing: ${path.join(sharedHome, ".credentials.yaml")}`);
  });

  it("migrates the old shared settings symlink without writing through it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-settings-migration-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    const privateHome = path.join(stateDir, "dsh-home");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await mkdir(privateHome, { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "theme: shared\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    await symlink(path.join(sharedHome, "settings.yaml"), path.join(privateHome, "settings.yaml"));

    await prepareDeepSeekHarnessHome({ sharedHome, stateDir });

    expect((await lstat(path.join(privateHome, "settings.yaml"))).isSymbolicLink()).toBe(false);
    expect(await readFile(path.join(privateHome, "settings.yaml"), "utf8")).toBe("theme: shared\n");
    expect(await readFile(path.join(sharedHome, "settings.yaml"), "utf8")).toBe("theme: shared\n");
  });

  it("adds a sandboxed full-auto permission preset without weakening bypass mode", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-permissions-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    await writeFile(
      path.join(sharedHome, "cordis.patch.yml"),
      "- id: session-title\n  config:\n    fallbackMaxWords: 7\n",
      "utf8",
    );

    const prepared = await prepareDeepSeekHarnessHome({ sharedHome, stateDir });
    const patch = await readFile(prepared.patchPath, "utf8");

    expect(patch).toContain("fallbackMaxWords: 7");
    expect(patch).toMatch(/full-auto:\s+?sandbox: workspace-write\s+?approval: never/s);
    expect(patch).toMatch(/danger-full-access:\s+?sandbox: danger-full-access\s+?approval: never/s);
    expect(patch).toMatch(/workspace-write:\s+?sandbox: workspace-write\s+?approval: ask/s);
    expect(patch).not.toContain("never-copy-me");
  });

  it("replaces an empty-array shared patch with a valid permission patch sequence", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-empty-patch-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, "cordis.patch.yml"), "# no shared patches\n[]\n", "utf8");

    const prepared = await prepareDeepSeekHarnessHome({ sharedHome, stateDir });
    const patch = await readFile(prepared.patchPath, "utf8");

    expect(patch).not.toMatch(/^\s*\[\]\s*$/m);
    expect(patch).toMatch(/^- id: permission/m);
    expect(patch).toMatch(/full-auto:\s+?sandbox: workspace-write\s+?approval: never/s);
  });

  it("disables the native Web GUI identity only inside the private bridge home", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-surface-")); roots.push(root);
    const sharedHome = path.join(root, "shared"), stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n");
    const sharedPatch = "- id: connection\n  config:\n    trustedHosts: []\n    maxRequestBodyBytes: 67108864\n- id: web-runtime\n  config:\n    surfaceContext: true\n";
    await writeFile(path.join(sharedHome, "cordis.patch.yml"), sharedPatch);
    for (let start = 0; start < 2; start++) {
      const prepared = await prepareDeepSeekHarnessHome({ sharedHome, stateDir });
      const patch = await readFile(prepared.patchPath, "utf8");
      expect(patch).toMatch(/- id: web-runtime\s+config:\s+openBrowser: false\s+printUrl: true\s+surfaceContext: false/);
      expect(patch.startsWith(sharedPatch)).toBe(true);
      expect(patch.match(/trustedHosts:/g)).toHaveLength(1);
      expect(patch.match(/- id: connection/g)).toHaveLength(1);
      expect(patch.lastIndexOf("surfaceContext: false")).toBeGreaterThan(patch.indexOf("surfaceContext: true"));
      expect(patch.match(/surfaceContext: false/g)).toHaveLength(1);
      expect(await readFile(path.join(sharedHome, "cordis.patch.yml"), "utf8")).toBe(sharedPatch);
    }
  });

  it("adds the TaroCub Search MCP without writing provider secrets into the private patch", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-search-mcp-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");

    const prepared = await prepareDeepSeekHarnessHome({
      sharedHome,
      stateDir,
      searchMcp: {
        command: "/Applications/Taro Cub/node",
        args: ["/Applications/Taro Cub/search-mcp-server.js"],
        cwd: "/Users/example/workspace",
      },
    });
    const patch = await readFile(prepared.patchPath, "utf8");

    expect(patch).toMatch(/^- insert:\s+?- id: mcp-cctb-search-bridge/m);
    expect(patch).toContain("name: '@deepseek-ai/dsh-mcp-client'");
    expect(patch).toContain("serverName: cctb_search");
    expect(patch).toContain('command: "/Applications/Taro Cub/node"');
    expect(patch).toContain('args: ["/Applications/Taro Cub/search-mcp-server.js"]');
    expect(patch).toContain('cwd: "/Users/example/workspace"');
    expect(patch).toContain("BRAVE_API_KEY: !!js process.env.BRAVE_API_KEY || ''");
    expect(patch).toContain("TAVILY_API_KEY: !!js process.env.TAVILY_API_KEY || ''");
    expect(patch).not.toContain("never-copy-me");
    expect(prepared.searchMcpOwner).toBe("bridge");
  });

  it("keeps bridge ownership for a legacy companion-only plugin", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-legacy-plugin-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    await installSearchPlugin(sharedHome, { version: "0.1.278" });

    const prepared = await prepareDeepSeekHarnessHome({
      sharedHome,
      stateDir,
      searchMcp: { command: "node", args: ["search.js"], cwd: root },
    });
    const patch = await readFile(prepared.patchPath, "utf8");

    expect(prepared.searchMcpOwner).toBe("bridge");
    expect(patch).toContain("id: mcp-cctb-search-bridge");
    expect(patch).not.toMatch(/^\s+- id: mcp-cctb-search$/m);
  });

  it("uses a valid plugin Search MCP without appending a duplicate private client", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-current-plugin-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    await installSearchPlugin(sharedHome, {
      version: "0.2.0",
      tarocub: {
        searchMcp: true,
        searchMcpProtocol: 1,
        searchMcpEntrypoint: "./dist/search-mcp.js",
      },
    });

    const prepared = await prepareDeepSeekHarnessHome({
      sharedHome,
      stateDir,
      searchMcp: { command: "node", args: ["search.js"], cwd: root },
    });
    const patch = await readFile(prepared.patchPath, "utf8");

    expect(prepared.searchMcpOwner).toBe("plugin");
    expect(patch).not.toContain("id: mcp-cctb-search");
  });

  it("keeps recognizing the legacy package name after the public rebrand", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-renamed-plugin-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    await installSearchPlugin(sharedHome, {
      version: "0.2.3",
      tarocub: {
        searchMcp: true,
        searchMcpProtocol: 1,
        searchMcpEntrypoint: "./dist/search-mcp.js",
      },
    }, { packageName: LEGACY_SEARCH_PLUGIN_NAME });

    const prepared = await prepareDeepSeekHarnessHome({
      sharedHome,
      stateDir,
      searchMcp: { command: "node", args: ["search.js"], cwd: root },
    });

    expect(prepared.searchMcpOwner).toBe("plugin");
  });

  it("falls back with a diagnostic when a plugin claims Search MCP but lacks its entrypoint", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-broken-plugin-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    const diagnostics: string[] = [];
    await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    await installSearchPlugin(sharedHome, {
      version: "0.2.0",
      tarocub: {
        searchMcp: true,
        searchMcpProtocol: 1,
        searchMcpEntrypoint: "./dist/search-mcp.js",
      },
    }, { createEntrypoint: false });

    const prepared = await prepareDeepSeekHarnessHome({
      sharedHome,
      stateDir,
      searchMcp: { command: "node", args: ["search.js"], cwd: root },
      onDiagnostic: (message) => diagnostics.push(message),
    });
    const patch = await readFile(prepared.patchPath, "utf8");

    expect(prepared.searchMcpOwner).toBe("bridge");
    expect(patch).toContain("id: mcp-cctb-search-bridge");
    expect(patch).not.toMatch(/^\s+- id: mcp-cctb-search$/m);
    expect(diagnostics).toContainEqual(expect.stringMatching(/entrypoint.*missing/i));
  });

  it("falls back when a Search MCP plugin manifest points to a missing Harness patch", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-missing-plugin-patch-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    const diagnostics: string[] = [];
    await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    await installSearchPlugin(sharedHome, {
      version: "0.2.1",
      tarocub: {
        searchMcp: true,
        searchMcpProtocol: 1,
        searchMcpEntrypoint: "./dist/search-mcp.js",
      },
    }, { createPatch: false });

    const prepared = await prepareDeepSeekHarnessHome({
      sharedHome,
      stateDir,
      searchMcp: { command: "node", args: ["search.js"], cwd: root },
      onDiagnostic: (message) => diagnostics.push(message),
    });
    const patch = await readFile(prepared.patchPath, "utf8");

    expect(prepared.searchMcpOwner).toBe("bridge");
    expect(patch).toContain("id: mcp-cctb-search-bridge");
    expect(diagnostics).toContainEqual(expect.stringMatching(/patch.*missing/i));
  });

  it("falls back when the plugin patch does not register the declared Search MCP", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-invalid-plugin-patch-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    const diagnostics: string[] = [];
    await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    await installSearchPlugin(sharedHome, {
      version: "0.2.1",
      tarocub: {
        searchMcp: true,
        searchMcpProtocol: 1,
        searchMcpEntrypoint: "./dist/search-mcp.js",
      },
    }, {
      patchContents: "- insert:\n    - id: unrelated-plugin\n      name: unrelated\n",
    });

    const prepared = await prepareDeepSeekHarnessHome({
      sharedHome,
      stateDir,
      searchMcp: { command: "node", args: ["search.js"], cwd: root },
      onDiagnostic: (message) => diagnostics.push(message),
    });
    const patch = await readFile(prepared.patchPath, "utf8");

    expect(prepared.searchMcpOwner).toBe("bridge");
    expect(patch).toContain("id: mcp-cctb-search-bridge");
    expect(diagnostics).toContainEqual(expect.stringMatching(/does not register/i));
  });

  it("does not accept Search MCP tokens scattered across unrelated patch components", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-scattered-plugin-patch-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    await installSearchPlugin(sharedHome, {
      version: "0.2.1",
      tarocub: {
        searchMcp: true,
        searchMcpProtocol: 1,
        searchMcpEntrypoint: "./dist/search-mcp.js",
      },
    }, {
      patchContents: [
        "- insert:",
        "    - id: mcp-cctb-search",
        "      name: unrelated-client",
        "    - id: unrelated-component",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config:",
        "        serverName: cctb_search",
        "        args:",
        "          - ./dist/search-mcp.js",
        "",
      ].join("\n"),
    });

    const prepared = await prepareDeepSeekHarnessHome({
      sharedHome,
      stateDir,
      searchMcp: { command: "node", args: ["search.js"], cwd: root },
    });

    expect(prepared.searchMcpOwner).toBe("bridge");
  });

  it("rejects a plugin patch path that escapes the installed package", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-escaping-plugin-patch-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    const diagnostics: string[] = [];
    await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    await installSearchPlugin(sharedHome, {
      version: "0.2.1",
      dsh: { bundle: { patch: "../cordis.patch.yml" } },
      tarocub: {
        searchMcp: true,
        searchMcpProtocol: 1,
        searchMcpEntrypoint: "./dist/search-mcp.js",
      },
    });

    const prepared = await prepareDeepSeekHarnessHome({
      sharedHome,
      stateDir,
      searchMcp: { command: "node", args: ["search.js"], cwd: root },
      onDiagnostic: (message) => diagnostics.push(message),
    });

    expect(prepared.searchMcpOwner).toBe("bridge");
    expect(diagnostics).toContainEqual(expect.stringMatching(/patch.*escapes/i));
  });
});

class FakeReadable extends EventEmitter {
  emitData(value: string): void {
    this.emit("data", Buffer.from(value, "utf8"));
  }
}

class FakeChild extends EventEmitter implements DeepSeekHarnessChildProcess {
  readonly stdout = new FakeReadable();
  readonly stderr = new FakeReadable();
  readonly killCalls: Array<NodeJS.Signals | undefined> = [];
  // No real OS process belongs to this test double.
  pid: number | undefined;

  kill(signal?: NodeJS.Signals): boolean {
    this.killCalls.push(signal);
    queueMicrotask(() => this.emit("close", 0, signal ?? null));
    return true;
  }
}

class FakeProtocol {
  readonly requests: Array<{ method: string; payload: unknown }> = [];
  readonly responses: Array<{ rpcId: string; value: unknown }> = [];
  handlers: DeepSeekHarnessProtocolHandlers | undefined;
  closed = false;

  async connect(handlers: DeepSeekHarnessProtocolHandlers): Promise<void> {
    this.handlers = handlers;
  }

  async request(method: string, payload: unknown): Promise<unknown> {
    this.requests.push({ method, payload });
    return { accepted: true };
  }

  async respond(rpcId: string, value: unknown): Promise<{ accepted: true }> {
    this.responses.push({ rpcId, value });
    return { accepted: true };
  }

  async respondError(): Promise<{ accepted: true }> {
    return { accepted: true };
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  emitMux(frame: DeepSeekHarnessServerRequest): void {
    void this.handlers?.onMuxFrame(frame);
  }
}

class BlockingProtocol extends FakeProtocol {
  connectStarted = false;
  private releaseConnect!: () => void;
  private readonly connectBarrier = new Promise<void>((resolve) => {
    this.releaseConnect = resolve;
  });

  override async connect(handlers: DeepSeekHarnessProtocolHandlers): Promise<void> {
    this.handlers = handlers;
    this.connectStarted = true;
    await this.connectBarrier;
  }

  release(): void {
    this.releaseConnect();
  }
}

describe("DeepSeekHarnessHost", () => {
  it("surfaces contained protocol failures without logging the raw downlink frame", () => {
    const diagnostics: string[] = [];
    const options = createDeepSeekHarnessProtocolOptions((message) => diagnostics.push(message));

    options.onMalformedFrame?.(new Error("invalid server request"), '{"token":"do-not-log"}');
    options.onHandlerError?.(new Error("projection consumer failed"));

    expect(diagnostics).toEqual([
      "DeepSeek Harness ignored a malformed downlink frame: invalid server request",
      "DeepSeek Harness downlink handler failed: projection consumer failed",
    ]);
    expect(diagnostics.join("\n")).not.toContain("do-not-log");
  });

  it("owns a private random-port dsh web process and delegates protocol traffic", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-process-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    await installSearchPlugin(sharedHome, {
      version: "0.2.0",
      tarocub: {
        searchMcp: true,
        searchMcpProtocol: 1,
        searchMcpEntrypoint: "./dist/search-mcp.js",
      },
    });
    const child = new FakeChild();
    const spawnCalls: Parameters<SpawnDeepSeekHarness>[] = [];
    const spawnDsh: SpawnDeepSeekHarness = (...args) => {
      spawnCalls.push(args);
      return child;
    };
    const protocol = new FakeProtocol();
    const protocolFactory = vi.fn(() => protocol);
    const host = new DeepSeekHarnessHost({
      executable: "/opt/homebrew/bin/dsh",
      sharedHome,
      stateDir,
      workspacePath: "/workspace",
      childEnv: { HOME: "/Users/test" },
      spawnDsh,
      protocolFactory,
      startupTimeoutMs: 1_000,
    });
    const received: DeepSeekHarnessServerRequest[] = [];

    const connecting = host.connect({
      onMuxFrame: (frame) => {
        received.push(frame);
      },
      onHostFrame: () => {},
    });
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    child.stdout.emitData("booting\ndsh web: http://127.0.0.1:");
    child.stdout.emitData("43123\n");
    await connecting;

    expect(spawnCalls[0]?.[0]).toBe("/opt/homebrew/bin/dsh");
    expect(spawnCalls[0]?.[1]).toEqual([
      "web",
      "--no-open",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
    ]);
    expect(spawnCalls[0]?.[2]).toMatchObject({
      cwd: "/workspace",
      stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
      env: {
        HOME: "/Users/test",
        DSH_HOME: path.join(stateDir, "dsh-home"),
        DSH_PERMISSION_MODE: "workspace-write",
        TAROCUB_SEARCH_MCP_OWNER: "plugin",
      },
    });
    expect(protocolFactory).toHaveBeenCalledWith("http://127.0.0.1:43123");
    expect(child.stdout.listenerCount("data")).toBeGreaterThan(0);
    expect(child.stderr.listenerCount("data")).toBeGreaterThan(0);

    await expect(host.request("session.cancel", { sessionId: "session-1" })).resolves.toEqual({
      accepted: true,
    });
    expect(protocol.requests).toEqual([{
      method: "session.cancel",
      payload: { sessionId: "session-1" },
    }]);

    await host.close();
    expect(protocol.closed).toBe(true);
    expect(child.killCalls).toEqual(["SIGTERM"]);
  });

  it("passes the authenticated startup URL from current Harness releases to the protocol", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-auth-url-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    const child = new FakeChild();
    const protocolFactory = vi.fn(() => new FakeProtocol());
    const host = new DeepSeekHarnessHost({
      executable: "dsh",
      sharedHome,
      stateDir,
      workspacePath: "/workspace",
      spawnDsh: () => child,
      protocolFactory,
      startupTimeoutMs: 50,
    });
    const launchToken = "temporary-launch-token-123";

    const connecting = host.connect({ onMuxFrame: () => {}, onHostFrame: () => {} });
    await vi.waitFor(() => expect(child.stdout.listenerCount("data")).toBeGreaterThan(0));
    child.stdout.emitData(`dsh web: http://127.0.0.1:43125/?token=${launchToken}\n`);
    await connecting;

    expect(protocolFactory).toHaveBeenCalledWith(
      `http://127.0.0.1:43125/?token=${launchToken}`,
    );
    await host.close();
  });

  it("never includes a Harness launch token in startup diagnostics", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-auth-redaction-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    const child = new FakeChild();
    const host = new DeepSeekHarnessHost({
      executable: "dsh",
      sharedHome,
      stateDir,
      workspacePath: "/workspace",
      spawnDsh: () => child,
      protocolFactory: () => new FakeProtocol(),
      startupTimeoutMs: 50,
    });
    const launchToken = "do-not-log-this-launch-token";

    const connecting = host.connect({ onMuxFrame: () => {}, onHostFrame: () => {} });
    await vi.waitFor(() => expect(child.stdout.listenerCount("data")).toBeGreaterThan(0));
    child.stdout.emitData(`dsh web: http://localhost:43125/?token=${launchToken}\n`);

    await expect(connecting).rejects.toThrow("unsafe startup URL");
    await expect(connecting).rejects.not.toThrow(launchToken);
    await host.close();
  });

  it("rejects startup immediately when dsh exits before publishing its URL", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-start-fail-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    const child = new FakeChild();
    let spawned = false;
    const host = new DeepSeekHarnessHost({
      executable: "dsh",
      sharedHome,
      stateDir,
      workspacePath: "/workspace",
      spawnDsh: () => {
        spawned = true;
        return child;
      },
      protocolFactory: () => new FakeProtocol(),
      startupTimeoutMs: 5_000,
    });

    const connecting = host.connect({ onMuxFrame: () => {}, onHostFrame: () => {} });
    await vi.waitFor(() => expect(spawned).toBe(true));
    child.stderr.emitData("configuration failed\n");
    child.emit("close", 2, null);

    await expect(connecting).rejects.toThrow(/exited before startup.*configuration failed/i);
    await host.close();
  });

  it("rejects startup when the host closes during protocol connection", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-close-during-connect-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    const child = new FakeChild();
    const protocol = new BlockingProtocol();
    let spawned = false;
    const host = new DeepSeekHarnessHost({
      executable: "dsh",
      sharedHome,
      stateDir,
      workspacePath: "/workspace",
      spawnDsh: () => {
        spawned = true;
        return child;
      },
      protocolFactory: () => protocol,
      startupTimeoutMs: 1_000,
    });

    const connecting = host.connect({ onMuxFrame: () => {}, onHostFrame: () => {} });
    void connecting.catch(() => {});
    await vi.waitFor(() => expect(spawned).toBe(true));
    child.stdout.emitData("dsh web: http://127.0.0.1:43124\n");
    await vi.waitFor(() => expect(protocol.connectStarted).toBe(true));
    await host.close();
    protocol.release();

    await expect(connecting).rejects.toThrow("closed during startup");
  });

  it("restarts after a running dsh process crashes and only then reports reconnect", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-restart-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    const children = [new FakeChild(), new FakeChild()];
    const protocols = [new FakeProtocol(), new FakeProtocol()];
    let spawnIndex = 0;
    let protocolIndex = 0;
    const onDisconnect = vi.fn();
    const onReconnect = vi.fn();
    const host = new DeepSeekHarnessHost({
      executable: "dsh",
      sharedHome,
      stateDir,
      workspacePath: "/workspace",
      spawnDsh: () => children[spawnIndex++]!,
      protocolFactory: () => protocols[protocolIndex++]!,
      startupTimeoutMs: 1_000,
      restartDelayMs: 1,
    });

    const connecting = host.connect({
      onMuxFrame: () => {},
      onHostFrame: () => {},
      onDisconnect,
      onReconnect,
    });
    await vi.waitFor(() => expect(spawnIndex).toBe(1));
    children[0]!.stdout.emitData("dsh web: http://127.0.0.1:43123\n");
    await connecting;

    children[0]!.emit("close", 1, null);
    await vi.waitFor(() => expect(spawnIndex).toBe(2));
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    expect(onReconnect).not.toHaveBeenCalled();
    children[1]!.stdout.emitData("dsh web: http://127.0.0.1:43124\n");
    await vi.waitFor(() => expect(onReconnect).toHaveBeenCalledTimes(1));
    expect(onReconnect).toHaveBeenCalledWith({ reason: "host-restart" });

    await host.request("session.list", {});
    expect(protocols[0]!.closed).toBe(true);
    expect(protocols[1]!.requests).toEqual([{ method: "session.list", payload: {} }]);
    await host.close();
  });

  it("backs off exponentially when the replacement dsh keeps failing to start", async () => {
    // A permanently failing spawn used to retry every restartDelayMs forever.
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-backoff-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    const children: FakeChild[] = [];
    const diagnostics: string[] = [];
    const host = new DeepSeekHarnessHost({
      executable: "dsh",
      sharedHome,
      stateDir,
      workspacePath: "/workspace",
      spawnDsh: () => {
        const child = new FakeChild();
        children.push(child);
        // Every replacement dies immediately.
        if (children.length > 1) {
          setTimeout(() => child.emit("close", 1, null), 0);
        }
        return child;
      },
      protocolFactory: () => new FakeProtocol(),
      startupTimeoutMs: 1_000,
      restartDelayMs: 10,
      onDiagnostic: (message) => {
        diagnostics.push(message);
      },
    });

    const connecting = host.connect({
      onMuxFrame: () => {},
      onHostFrame: () => {},
      onDisconnect: () => {},
      onReconnect: () => {},
    });
    await vi.waitFor(() => expect(children.length).toBe(1));
    children[0]!.stdout.emitData("dsh web: http://127.0.0.1:43123\n");
    await connecting;

    children[0]!.emit("close", 1, null);
    await new Promise((resolve) => setTimeout(resolve, 400));
    // Fixed 10ms retries would have produced dozens of spawns in 400ms; with
    // 10/20/40/80/160ms backoff only a handful fit.
    expect(children.length).toBeGreaterThanOrEqual(3);
    expect(children.length).toBeLessThanOrEqual(8);
    expect(diagnostics.some((line) => /attempt \d+, next in \d+ms/.test(line))).toBe(true);
    await host.close();
  });

  it("treats a runtime child-process error as a restartable host failure", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-runtime-error-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    const children = [new FakeChild(), new FakeChild()];
    const protocols = [new FakeProtocol(), new FakeProtocol()];
    let spawnIndex = 0;
    let protocolIndex = 0;
    const onDisconnect = vi.fn();
    const onReconnect = vi.fn();
    const diagnostics: string[] = [];
    const host = new DeepSeekHarnessHost({
      executable: "dsh",
      sharedHome,
      stateDir,
      workspacePath: "/workspace",
      spawnDsh: () => children[spawnIndex++]!,
      protocolFactory: () => protocols[protocolIndex++]!,
      startupTimeoutMs: 1_000,
      restartDelayMs: 1,
      onDiagnostic: (message) => diagnostics.push(message),
    });

    const connecting = host.connect({
      onMuxFrame: () => {},
      onHostFrame: () => {},
      onDisconnect,
      onReconnect,
    });
    await vi.waitFor(() => expect(spawnIndex).toBe(1));
    children[0]!.stdout.emitData("dsh web: http://127.0.0.1:43123\n");
    await connecting;

    children[0]!.emit("error", new Error("runtime pipe failed"));
    await vi.waitFor(() => expect(spawnIndex).toBe(2));
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    expect(diagnostics).toContainEqual(expect.stringContaining("runtime pipe failed"));
    children[1]!.stdout.emitData("dsh web: http://127.0.0.1:43124\n");
    await vi.waitFor(() => expect(onReconnect).toHaveBeenCalledWith({ reason: "host-restart" }));

    await host.close();
  });

  it("still reports a host restart when an RPC request starts the replacement before the timer", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-request-restart-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    const children = [new FakeChild(), new FakeChild()];
    const protocols = [new FakeProtocol(), new FakeProtocol()];
    let spawnIndex = 0;
    let protocolIndex = 0;
    const onReconnect = vi.fn();
    const host = new DeepSeekHarnessHost({
      executable: "dsh",
      sharedHome,
      stateDir,
      workspacePath: "/workspace",
      spawnDsh: () => children[spawnIndex++]!,
      protocolFactory: () => protocols[protocolIndex++]!,
      startupTimeoutMs: 1_000,
      restartDelayMs: 60_000,
    });

    const connecting = host.connect({
      onMuxFrame: () => {},
      onHostFrame: () => {},
      onReconnect,
    });
    await vi.waitFor(() => expect(spawnIndex).toBe(1));
    children[0]!.stdout.emitData("dsh web: http://127.0.0.1:43123\n");
    await connecting;

    children[0]!.emit("close", 1, null);
    const request = host.request("session.list", {});
    await vi.waitFor(() => expect(spawnIndex).toBe(2));
    children[1]!.stdout.emitData("dsh web: http://127.0.0.1:43124\n");

    await expect(request).resolves.toEqual({ accepted: true });
    expect(onReconnect).toHaveBeenCalledTimes(1);
    expect(onReconnect).toHaveBeenCalledWith({ reason: "host-restart" });
    await host.close();
  });

  it("discards a replacement protocol when reconnect recovery fails", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-recovery-fail-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    const children = [new FakeChild(), new FakeChild(), new FakeChild()];
    const protocols = [new FakeProtocol(), new FakeProtocol(), new FakeProtocol()];
    let spawnIndex = 0;
    let protocolIndex = 0;
    const onReconnect = vi.fn()
      .mockRejectedValueOnce(new Error("history recovery failed"))
      .mockResolvedValue(undefined);
    const host = new DeepSeekHarnessHost({
      executable: "dsh",
      sharedHome,
      stateDir,
      workspacePath: "/workspace",
      spawnDsh: () => children[spawnIndex++]!,
      protocolFactory: () => protocols[protocolIndex++]!,
      startupTimeoutMs: 1_000,
      restartDelayMs: 60_000,
    });

    const connecting = host.connect({ onMuxFrame: () => {}, onHostFrame: () => {}, onReconnect });
    await vi.waitFor(() => expect(spawnIndex).toBe(1));
    children[0]!.stdout.emitData("dsh web: http://127.0.0.1:43123\n");
    await connecting;

    children[0]!.emit("close", 1, null);
    const failedRequest = host.request("session.list", {});
    await vi.waitFor(() => expect(spawnIndex).toBe(2));
    children[1]!.stdout.emitData("dsh web: http://127.0.0.1:43124\n");
    await expect(failedRequest).rejects.toThrow("history recovery failed");
    expect(protocols[1]!.closed).toBe(true);

    const retriedRequest = host.request("session.list", {});
    await vi.waitFor(() => expect(spawnIndex).toBe(3));
    children[2]!.stdout.emitData("dsh web: http://127.0.0.1:43125\n");
    await expect(retriedRequest).resolves.toEqual({ accepted: true });
    expect(onReconnect).toHaveBeenCalledTimes(2);
    await host.close();
  });

  it("preserves restart identity when the replacement crashes during reconnect recovery", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "deepseek-harness-recovery-crash-"));
    roots.push(root);
    const sharedHome = path.join(root, "shared");
    const stateDir = path.join(root, "instance");
    await mkdir(path.join(sharedHome, "profiles"), { recursive: true });
    await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n", "utf8");
    const children = [new FakeChild(), new FakeChild(), new FakeChild()];
    const protocols = [new FakeProtocol(), new FakeProtocol(), new FakeProtocol()];
    let spawnIndex = 0;
    let protocolIndex = 0;
    let finishFirstRecovery!: () => void;
    const firstRecovery = new Promise<void>((resolve) => {
      finishFirstRecovery = resolve;
    });
    const onReconnect = vi.fn()
      .mockImplementationOnce(async () => await firstRecovery)
      .mockResolvedValue(undefined);
    const host = new DeepSeekHarnessHost({
      executable: "dsh",
      sharedHome,
      stateDir,
      workspacePath: "/workspace",
      spawnDsh: () => children[spawnIndex++]!,
      protocolFactory: () => protocols[protocolIndex++]!,
      startupTimeoutMs: 1_000,
      restartDelayMs: 60_000,
    });

    const connecting = host.connect({ onMuxFrame: () => {}, onHostFrame: () => {}, onReconnect });
    await vi.waitFor(() => expect(spawnIndex).toBe(1));
    children[0]!.stdout.emitData("dsh web: http://127.0.0.1:43123\n");
    await connecting;

    children[0]!.emit("close", 1, null);
    const interruptedRequest = host.request("session.list", {});
    await vi.waitFor(() => expect(spawnIndex).toBe(2));
    children[1]!.stdout.emitData("dsh web: http://127.0.0.1:43124\n");
    await vi.waitFor(() => expect(onReconnect).toHaveBeenCalledTimes(1));

    children[1]!.emit("close", 1, null);
    await vi.waitFor(() => expect(protocols[1]!.closed).toBe(true));
    finishFirstRecovery();
    await expect(interruptedRequest).rejects.toThrow("exited during reconnect recovery");

    const recoveredRequest = host.request("session.list", {});
    await vi.waitFor(() => expect(spawnIndex).toBe(3));
    children[2]!.stdout.emitData("dsh web: http://127.0.0.1:43125\n");
    await expect(recoveredRequest).resolves.toEqual({ accepted: true });
    expect(onReconnect).toHaveBeenCalledTimes(2);
    expect(onReconnect).toHaveBeenNthCalledWith(2, { reason: "host-restart" });
    await host.close();
  });
});


it.runIf(process.platform !== "win32")("stops a real private Host's tool descendants even if they ignore SIGTERM", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dsh-process-tree-")); roots.push(root);
  const sharedHome = path.join(root, "home"), pidFile = path.join(root, "child.pid");
  await mkdir(path.join(sharedHome, "profiles", "web"), { recursive: true });
  await writeFile(path.join(sharedHome, "settings.yaml"), "{}\n");
  await writeFile(path.join(sharedHome, ".credentials.yaml"), "{}\n");
  const childScript = "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000)";
  const script = `const { spawn } = require('node:child_process'); const { writeFileSync } = require('node:fs');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.once('data', () => { writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); console.log('dsh web: http://127.0.0.1:43123'); });
    setInterval(() => {}, 1000);`;
  let processChild: ReturnType<typeof spawn> | undefined, descendant: number | undefined;
  const host = new DeepSeekHarnessHost({ executable: "fixture", sharedHome, stateDir: path.join(root, "state"), workspacePath: root,
    spawnDsh: () => { processChild = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] }); return processChild as unknown as DeepSeekHarnessChildProcess; },
    protocolFactory: () => new FakeProtocol(), startupTimeoutMs: 2000, shutdownTimeoutMs: 100,
  });
  try {
    await host.connect({ onMuxFrame: () => {}, onHostFrame: () => {} });
    descendant = Number(await readFile(pidFile, "utf8")); expect(descendant).toBeGreaterThan(1);
    await host.close();
    await vi.waitFor(() => { expect(() => process.kill(descendant!, 0)).toThrow(); }, { timeout: 3000, interval: 30 });
  } finally {
    await host.close(); processChild?.kill("SIGKILL");
    if (descendant) { try { process.kill(descendant, "SIGKILL"); } catch { /* Already reaped. */ } }
  }
});

describe("MCP connector storage sync & startup timeout (#727)", () => {
  async function createSourceHome(root: string, source: "web" | "desktop", mcpDoc?: unknown): Promise<string> {
    const sharedHome = path.join(root, `shared-${source}`);
    const profile = path.join(sharedHome, "profiles", source);
    await mkdir(profile, { recursive: true });
    await writeFile(path.join(profile, "package.json"), JSON.stringify({ dsh: { profile: { bundles: ["@deepseek-ai/dsh-web-app"] } } }), "utf8");
    await writeFile(path.join(profile, "cordis.patch.yml"), "[]\n", "utf8");
    await writeFile(path.join(sharedHome, ".credentials.yaml"), "fixture: synthetic\n", "utf8");
    await mkdir(path.join(sharedHome, "storages"), { recursive: true });
    await writeFile(path.join(sharedHome, "storages", "provider-cache"), `${source}-private-cache`, "utf8");
    if (mcpDoc !== undefined) {
      await writeFile(
        path.join(sharedHome, "storages", "mcp_connector.json"),
        typeof mcpDoc === "string" ? mcpDoc : `${JSON.stringify(mcpDoc, null, 2)}\n`,
        "utf8",
      );
    }
    return sharedHome;
  }

  const connectorPath = (home: string) => path.join(home, "storages", "mcp_connector.json");
  const unit = { name: "mcp_connector", version: 1 };
  const botConnection = { transport: "stdio", command: "node", args: ["fixture.js"], enabled: true };

  it.each([false, true])("projects only the DSH unit header and connections into the private file (legacy link: %s)", async linked => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-mcp-unit-")); roots.push(root);
    const stateDir = path.join(root, "bot");
    const sharedHome = await createSourceHome(root, "web", {
      unit: { ...unit, extra: "fixture-header-value" },
      global: { value: "fixture-global-value" },
      metadata: "fixture-root-value",
      tables: {
        connections: { fixture: botConnection },
        oauth_tokens: { fixture: "fixture-other-table-value" },
      },
    });
    const sharedBefore = await readFile(connectorPath(sharedHome), "utf8");
    const privateFile = connectorPath(path.join(stateDir, "dsh-home"));
    if (linked) {
      await mkdir(path.dirname(privateFile), { recursive: true });
      await symlink(connectorPath(sharedHome), privateFile);
    }
    const onDiagnostic = vi.fn();
    await prepareDeepSeekHarnessHome({ sharedHome, stateDir, onDiagnostic });
    expect(JSON.parse(await readFile(privateFile, "utf8"))).toEqual({ unit, tables: { connections: { fixture: botConnection } } });
    expect((await lstat(privateFile)).isSymbolicLink()).toBe(false);
    expect(await readFile(connectorPath(sharedHome), "utf8")).toBe(sharedBefore);
    expect(onDiagnostic.mock.calls.map(String).join("\n")).not.toMatch(/fixture-(header|global|root|other-table)-value/);
  });

  it("repairs an old headerless private file from an empty standard source and preserves private data", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-mcp-repair-")); roots.push(root);
    const stateDir = path.join(root, "bot");
    const sharedHome = await createSourceHome(root, "desktop", { unit, global: null, tables: { connections: {} } });
    const prepared = await prepareDeepSeekHarnessHome({ sharedHome, stateDir, source: "desktop" });
    const privateFile = connectorPath(prepared.home);
    const legacy = {
      global: { local: true },
      tables: { connections: { bot: botConnection }, private_table: { fixture: "local-only" } },
    };
    await writeFile(privateFile, JSON.stringify(legacy));
    const sharedBefore = await readFile(connectorPath(sharedHome), "utf8");

    await prepareDeepSeekHarnessHome({ sharedHome, stateDir, source: "desktop" });
    expect(JSON.parse(await readFile(privateFile, "utf8"))).toEqual({ ...legacy, unit });
    const beforeRestart = await lstat(privateFile);
    await prepareDeepSeekHarnessHome({ sharedHome, stateDir, source: "desktop" });
    expect((await lstat(privateFile)).ino).toBe(beforeRestart.ino);
    expect((await lstat(privateFile)).mtimeMs).toBe(beforeRestart.mtimeMs);
    expect(await readFile(connectorPath(sharedHome), "utf8")).toBe(sharedBefore);
  });

  it("retains a standard header while carrying only Bot-owned connections between sources without a connector file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-mcp-bot-unit-")); roots.push(root);
    const stateDir = path.join(root, "bot");
    const web = { sharedHome: await createSourceHome(root, "web"), stateDir, source: "web" as const };
    const desktop = { sharedHome: await createSourceHome(root, "desktop"), stateDir, source: "desktop" as const };
    const webPrepared = await prepareDeepSeekHarnessHome(web);
    const webFile = connectorPath(webPrepared.home);
    const webData = { unit, global: null, tables: { connections: { bot: botConnection }, private_table: { fixture: "local-only" } } };
    await mkdir(path.dirname(webFile), { recursive: true });
    await writeFile(webFile, JSON.stringify(webData));

    const desktopPrepared = await prepareDeepSeekHarnessHome(desktop);
    const desktopFile = connectorPath(desktopPrepared.home);
    const desktopData = { unit, tables: { connections: { bot: botConnection } } };
    expect(JSON.parse(await readFile(desktopFile, "utf8"))).toEqual(desktopData);
    expect(await readFile(webFile, "utf8")).toBe(JSON.stringify(webData));
    await prepareDeepSeekHarnessHome(desktop);
    expect(JSON.parse(await readFile(desktopFile, "utf8"))).toEqual(desktopData);

    desktopData.tables.connections.bot = { ...botConnection, args: ["edited.js"] };
    await writeFile(desktopFile, JSON.stringify(desktopData));
    await prepareDeepSeekHarnessHome(web);
    expect(JSON.parse(await readFile(webFile, "utf8"))).toEqual({
      ...webData, tables: { ...webData.tables, connections: desktopData.tables.connections },
    });

    const desktopBefore = await readFile(desktopFile, "utf8");
    const newerWeb = JSON.stringify({ ...webData, unit: { ...unit, version: 2 } });
    const marker = path.join(stateDir, "dsh-mcp-last-home.json");
    const markerBefore = await readFile(marker, "utf8");
    await writeFile(webFile, newerWeb);
    await prepareDeepSeekHarnessHome(desktop);
    expect(await readFile(desktopFile, "utf8")).toBe(desktopBefore);
    expect(await readFile(webFile, "utf8")).toBe(newerWeb);
    expect(await readFile(marker, "utf8")).toBe(markerBefore);
    for (const { sharedHome } of [web, desktop]) {
      await expect(lstat(connectorPath(sharedHome))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it.each([
    ["another unit version", { unit: { ...unit, version: 2 } }],
    ["another legacy version", { version: 2 }],
    ["a foreign unit", { unit: { ...unit, name: "foreign" } }],
    ["an invalid version", { unit: { ...unit, version: -1 } }],
  ])("leaves a private MCP file with %s byte-identical", async (_label, header) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-mcp-unit-conflict-")); roots.push(root);
    const stateDir = path.join(root, "bot");
    const sharedHome = await createSourceHome(root, "web", { unit, global: null, tables: { connections: { shared: botConnection } } });
    const privateFile = connectorPath(path.join(stateDir, "dsh-home"));
    await mkdir(path.dirname(privateFile), { recursive: true });
    const original = JSON.stringify({ ...header, tables: { connections: { bot: botConnection } } });
    await writeFile(privateFile, original);
    await prepareDeepSeekHarnessHome({ sharedHome, stateDir });
    expect(await readFile(privateFile, "utf8")).toBe(original);
  });

  it("syncs shared MCP connections into Desktop/Web private homes, tracks updates and deletions, preserves Bot-owned entries, and keeps other storages private", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-mcp-sync-")); roots.push(root);
    const stateDir = path.join(root, "bot");
    const desktopShared = await createSourceHome(root, "desktop", {
      version: 1,
      tables: {
        connections: {
          playwright: { transport: "stdio", command: "npx", args: ["-y", "@playwright/mcp@latest"], enabled: true, env: { SYNTHETIC_TOKEN: "fixture-tok-1" } },
          "chrome-devtools": { transport: "stdio", command: "npx", args: ["-y", "chrome-devtools-mcp@latest"], enabled: true },
        },
        oauth_tokens: {
          synthetic: "never-copy-other-tables",
        },
      },
    });

    const first = await prepareDeepSeekHarnessHome({ sharedHome: desktopShared, stateDir, source: "desktop" });
    const botMcpFile = path.join(first.home, "storages", "mcp_connector.json");
    const botMcp = JSON.parse(await readFile(botMcpFile, "utf8"));
    expect(botMcp.version).toBe(1);
    expect(Object.keys(botMcp.tables.connections).sort()).toEqual(["chrome-devtools", "playwright"]);
    expect(botMcp.tables.oauth_tokens).toBeUndefined();
    expect(botMcp.tables.connections.playwright.env.SYNTHETIC_TOKEN).toBe("fixture-tok-1");
    expect((await lstat(botMcpFile)).isSymbolicLink()).toBe(false);
    if (process.platform !== "win32") {
      expect((await lstat(botMcpFile)).mode & 0o777).toBe(0o600);
      expect((await lstat(path.join(first.home, "storages"))).mode & 0o777).toBe(0o700);
    }
    // Unrelated storages/ files remain isolated.
    await expect(lstat(path.join(first.home, "storages", "provider-cache"))).rejects.toMatchObject({ code: "ENOENT" });

    // Bot adds its own connection and locally edits a shared key; shared file is untouched.
    botMcp.tables.connections["bot-local"] = { transport: "stdio", command: "node", args: ["local.js"], enabled: true };
    botMcp.tables.connections.playwright = { transport: "stdio", command: "npx", args: ["bot-override"], enabled: false };
    await writeFile(botMcpFile, `${JSON.stringify(botMcp, null, 2)}\n`, "utf8");
    const sharedBefore = JSON.parse(await readFile(path.join(desktopShared, "storages", "mcp_connector.json"), "utf8"));
    expect(sharedBefore.tables.connections["bot-local"]).toBeUndefined();

    // Shared updates playwright and deletes chrome-devtools; next start updates playwright, removes chrome-devtools, keeps bot-local.
    await writeFile(path.join(desktopShared, "storages", "mcp_connector.json"), `${JSON.stringify({
      version: 1,
      tables: {
        connections: {
          playwright: { transport: "stdio", command: "npx", args: ["-y", "@playwright/mcp@next"], enabled: true },
        },
      },
    }, null, 2)}\n`, "utf8");
    await prepareDeepSeekHarnessHome({ sharedHome: desktopShared, stateDir, source: "desktop" });
    const afterUpdate = JSON.parse(await readFile(botMcpFile, "utf8"));
    expect(Object.keys(afterUpdate.tables.connections).sort()).toEqual(["bot-local", "playwright"]);
    expect(afterUpdate.tables.connections.playwright.args).toEqual(["-y", "@playwright/mcp@next"]);
    expect(afterUpdate.tables.connections["bot-local"].args).toEqual(["local.js"]);

    // No-op rerun does not rewrite the file when nothing changed.
    const statBefore = await lstat(botMcpFile);
    await prepareDeepSeekHarnessHome({ sharedHome: desktopShared, stateDir, source: "desktop" });
    const statAfter = await lstat(botMcpFile);
    expect(statAfter.ino).toBe(statBefore.ino);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
  });

  it("carries Bot-owned MCP connections across web <-> desktop source switches without leaking old shared connections or caches", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-mcp-switch-")); roots.push(root);
    const stateDir = path.join(root, "bot");
    const webShared = await createSourceHome(root, "web", {
      tables: { connections: { "web-shared": { transport: "stdio", command: "npx", args: ["web-mcp"], enabled: true } } },
    });
    const desktopShared = await createSourceHome(root, "desktop", {
      tables: { connections: { "desktop-shared": { transport: "stdio", command: "npx", args: ["desktop-mcp"], enabled: true } } },
    });

    const webPrep = await prepareDeepSeekHarnessHome({ sharedHome: webShared, stateDir, source: "web" });
    const webMcpFile = path.join(webPrep.home, "storages", "mcp_connector.json");
    const webMcp = JSON.parse(await readFile(webMcpFile, "utf8"));
    expect(Object.keys(webMcp.tables.connections)).toEqual(["web-shared"]);
    webMcp.tables.connections["bot-custom"] = { transport: "stdio", command: "node", args: ["custom.js"], enabled: true };
    await writeFile(webMcpFile, `${JSON.stringify(webMcp, null, 2)}\n`, "utf8");
    await writeFile(path.join(webPrep.home, "storages", "provider-cache"), "web-cache", "utf8");

    // Switch web -> desktop: bot-custom moves over, desktop-shared appears, web-shared and provider-cache stay behind.
    const desktopPrep = await prepareDeepSeekHarnessHome({ sharedHome: desktopShared, stateDir, source: "desktop" });
    const desktopMcp = JSON.parse(await readFile(path.join(desktopPrep.home, "storages", "mcp_connector.json"), "utf8"));
    expect(Object.keys(desktopMcp.tables.connections).sort()).toEqual(["bot-custom", "desktop-shared"]);
    await expect(lstat(path.join(desktopPrep.home, "storages", "provider-cache"))).rejects.toMatchObject({ code: "ENOENT" });

    // Bot adds another custom connection while on desktop, then switches desktop -> web.
    desktopMcp.tables.connections["bot-desktop-added"] = { transport: "stdio", command: "node", args: ["added.js"], enabled: true };
    await writeFile(path.join(desktopPrep.home, "storages", "mcp_connector.json"), `${JSON.stringify(desktopMcp, null, 2)}\n`, "utf8");
    await prepareDeepSeekHarnessHome({ sharedHome: webShared, stateDir, source: "web" });
    const backToWeb = JSON.parse(await readFile(webMcpFile, "utf8"));
    expect(Object.keys(backToWeb.tables.connections).sort()).toEqual(["bot-custom", "bot-desktop-added", "web-shared"]);

    // Bot deletes bot-custom while on web, switches web -> desktop, then desktop -> web:
    // bot-custom must NOT resurrect from the older copy in desktop or web.
    delete backToWeb.tables.connections["bot-custom"];
    backToWeb.tables.connections["bot-desktop-added"] = { transport: "stdio", command: "node", args: ["edited-on-web.js"], enabled: true };
    await writeFile(webMcpFile, `${JSON.stringify(backToWeb, null, 2)}\n`, "utf8");
    await prepareDeepSeekHarnessHome({ sharedHome: desktopShared, stateDir, source: "desktop" });
    const desktopAfterDelete = JSON.parse(await readFile(path.join(desktopPrep.home, "storages", "mcp_connector.json"), "utf8"));
    expect(Object.keys(desktopAfterDelete.tables.connections).sort()).toEqual(["bot-desktop-added", "desktop-shared"]);
    expect(desktopAfterDelete.tables.connections["bot-desktop-added"].args).toEqual(["edited-on-web.js"]);
    await prepareDeepSeekHarnessHome({ sharedHome: webShared, stateDir, source: "web" });
    const webAfterRoundTrip = JSON.parse(await readFile(webMcpFile, "utf8"));
    expect(Object.keys(webAfterRoundTrip.tables.connections).sort()).toEqual(["bot-desktop-added", "web-shared"]);
  });

  it("carries Bot-owned web connections into Desktop when the source switch happened before connector sync existed", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-mcp-legacy-switch-")); roots.push(root);
    const stateDir = path.join(root, "bot");
    const desktopShared = await createSourceHome(root, "desktop", {
      tables: { connections: { "desktop-shared": { transport: "stdio", command: "npx", args: ["desktop-mcp"], enabled: true } } },
    });
    // An older release: the Bot made a connection while on web, then switched to
    // desktop. No marker or tracked-key files exist yet.
    await mkdir(path.join(stateDir, "dsh-home", "storages"), { recursive: true });
    await writeFile(path.join(stateDir, "dsh-home", "storages", "mcp_connector.json"),
      `${JSON.stringify({ tables: { connections: { "bot-custom": { transport: "stdio", command: "node", args: ["custom.js"], enabled: true } } } })}\n`, "utf8");

    const prepared = await prepareDeepSeekHarnessHome({ sharedHome: desktopShared, stateDir, source: "desktop" });
    const doc = JSON.parse(await readFile(path.join(prepared.home, "storages", "mcp_connector.json"), "utf8"));
    expect(Object.keys(doc.tables.connections).sort()).toEqual(["bot-custom", "desktop-shared"]);

    // The marker now exists, so a connection the Bot deletes is not carried back.
    delete doc.tables.connections["bot-custom"];
    await writeFile(path.join(prepared.home, "storages", "mcp_connector.json"), `${JSON.stringify(doc)}\n`, "utf8");
    await prepareDeepSeekHarnessHome({ sharedHome: desktopShared, stateDir, source: "desktop" });
    const again = JSON.parse(await readFile(path.join(prepared.home, "storages", "mcp_connector.json"), "utf8"));
    expect(Object.keys(again.tables.connections)).toEqual(["desktop-shared"]);

    // Shared entries present in the desktop source are tracked on first sync so
    // later Desktop deletions still remove them.
    await writeFile(path.join(desktopShared, "storages", "mcp_connector.json"), `${JSON.stringify({ tables: { connections: {} } })}\n`, "utf8");
    await prepareDeepSeekHarnessHome({ sharedHome: desktopShared, stateDir, source: "desktop" });
    const afterSharedDelete = JSON.parse(await readFile(path.join(prepared.home, "storages", "mcp_connector.json"), "utf8"));
    expect(Object.keys(afterSharedDelete.tables.connections)).toEqual([]);
  });

  it("does not treat a legacy symlinked mcp_connector.json as Bot-owned during one-time migration", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-mcp-legacy-symlink-")); roots.push(root);
    const stateDir = path.join(root, "bot");
    const webShared = await createSourceHome(root, "web", {
      tables: { connections: { "web-only-shared": { transport: "stdio", command: "npx", args: ["web-mcp"], enabled: true } } },
    });
    const desktopShared = await createSourceHome(root, "desktop", {
      tables: { connections: { "desktop-shared": { transport: "stdio", command: "npx", args: ["desktop-mcp"], enabled: true } } },
    });
    await mkdir(path.join(stateDir, "dsh-home", "storages"), { recursive: true });
    await symlink(
      path.join(webShared, "storages", "mcp_connector.json"),
      path.join(stateDir, "dsh-home", "storages", "mcp_connector.json"),
    );

    const prepared = await prepareDeepSeekHarnessHome({ sharedHome: desktopShared, stateDir, source: "desktop" });
    const doc = JSON.parse(await readFile(path.join(prepared.home, "storages", "mcp_connector.json"), "utf8"));
    expect(Object.keys(doc.tables.connections)).toEqual(["desktop-shared"]);
  });

  it("fails quietly without leaking secrets when shared mcp_connector.json is malformed JSON", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-mcp-corrupt-")); roots.push(root);
    const stateDir = path.join(root, "bot");
    const desktopShared = await createSourceHome(root, "desktop", "{ broken SECRET_HEADER_VALUE");
    const onDiagnostic = vi.fn();

    const prepared = await prepareDeepSeekHarnessHome({ sharedHome: desktopShared, stateDir, source: "desktop", onDiagnostic });
    await expect(lstat(path.join(prepared.home, "storages", "mcp_connector.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(onDiagnostic.mock.calls.map(String).join("\n")).not.toContain("SECRET_HEADER_VALUE");
  });

  it("renders a clear localized startup-timeout message (direct and via { cause }) while retaining engine-cli classification", () => {
    const directErr = new DeepSeekHarnessStartupTimeoutError(45_000);
    const wrappedErr = new Error("DeepSeek Harness runtime error: timed out", { cause: directErr });
    for (const err of [directErr, wrappedErr]) {
      for (const locale of ["zh", "en", "ja"] as const) {
        const text = renderCoreUserFacingError(err, "engine", locale);
        expect(text).toContain("45");
        expect(renderedEngineFailure(text)?.category).toBe("engine-cli");
      }
    }
  });
});
