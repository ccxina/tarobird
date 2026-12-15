import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isValidOpenCodeModelId,
  OPENCODE_EFFORT_LEVELS,
  parseOpenCodeModelId,
} from "../src/codex/opencode-models.js";
import {
  discoverOpenCodeModels,
  fromOpenCodeEffort,
  parseOpenCodeEffortOptions,
  resetOpenCodeModelDiscoveryForTest,
  setOpenCodeCatalogReaderForTest,
  toOpenCodeEffort,
} from "../src/runtime/opencode-model-discovery.js";
import {
  opencodeConfigDir,
  resolveOpenCodeExecutable,
  resolveOpenCodeLaunchCommand,
} from "../src/runtime/opencode-executable.js";
import { readBotCapabilities } from "../src/runtime/bot-capabilities.js";
import { permissionOptions } from "../src/state/permission-options.js";
import { renderApprovalModeStatus, resolveApprovalModeForEngine } from "../src/state/approval-mode.js";
import { resolveModelBrand } from "../client/src/model-brand.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  resetOpenCodeModelDiscoveryForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("OpenCode executable & config discovery", () => {
  it("resolves config directory from OPENCODE_CONFIG_DIR, XDG_CONFIG_HOME, or HOME", () => {
    expect(opencodeConfigDir({ HOME: "/home/example", OPENCODE_CONFIG_DIR: "/custom/oc" }, "/home/example")).toBe("/custom/oc");
    expect(opencodeConfigDir({ HOME: "/home/example", XDG_CONFIG_HOME: "/xdg" }, "/home/example")).toBe("/xdg/opencode");
    expect(opencodeConfigDir({ HOME: "/home/example" }, "/home/example")).toBe("/home/example/.config/opencode");
  });

  it("prefers OPENCODE_EXECUTABLE override and falls back to ~/.opencode/bin", async () => {
    const root = await makeTempDir("oc-exec-");
    const home = path.join(root, "home");
    const binDir = path.join(home, ".opencode", "bin");
    await mkdir(binDir, { recursive: true });
    const installed = path.join(binDir, "opencode");
    await writeFile(installed, "#!/bin/sh\nexit 0\n");
    await chmod(installed, 0o755);

    expect(resolveOpenCodeExecutable({ HOME: home, PATH: "" }, "darwin")).toBe(installed);
    expect(resolveOpenCodeExecutable({ HOME: home, PATH: "", OPENCODE_EXECUTABLE: "/opt/bin/opencode" }, "darwin")).toBe("/opt/bin/opencode");
    expect(resolveOpenCodeLaunchCommand("/opt/bin/opencode", { PATH: "" }, "darwin")).toBe("/opt/bin/opencode");
    expect(resolveOpenCodeLaunchCommand("opencode", { PATH: binDir }, "darwin")).toBe(installed);
  });
});

describe("OpenCode model ID, effort mapping & catalog discovery", () => {
  it("validates and parses provider/model IDs strictly", () => {
    expect(isValidOpenCodeModelId("openai/gpt-5.4")).toBe(true);
    expect(isValidOpenCodeModelId("openrouter/anthropic/claude-opus-4-6")).toBe(true);
    expect(isValidOpenCodeModelId("gpt-5.4")).toBe(false);
    expect(isValidOpenCodeModelId("/gpt-5.4")).toBe(false);
    expect(isValidOpenCodeModelId("openai/")).toBe(false);
    expect(isValidOpenCodeModelId("-flag/model")).toBe(false);
    expect(isValidOpenCodeModelId("openai/gpt 5")).toBe(false);
    expect(isValidOpenCodeModelId(`openai/${"a".repeat(512)}`)).toBe(false);

    expect(parseOpenCodeModelId("openrouter/anthropic/claude-opus-4-6")).toEqual({
      provider: "openrouter",
      modelId: "anthropic/claude-opus-4-6",
    });
    expect(parseOpenCodeModelId("invalid")).toBeUndefined();
  });

  it("maps effort levels cleanly between TaroBird and OpenCode ACP", () => {
    expect(OPENCODE_EFFORT_LEVELS).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(toOpenCodeEffort("")).toBe("default");
    expect(toOpenCodeEffort(undefined)).toBe("default");
    expect(toOpenCodeEffort("off")).toBe("none");
    expect(toOpenCodeEffort("high")).toBe("high");

    expect(fromOpenCodeEffort("default")).toBe("");
    expect(fromOpenCodeEffort("")).toBe("");
    expect(fromOpenCodeEffort("none")).toBe("off");
    expect(fromOpenCodeEffort("xhigh")).toBe("xhigh");
    expect(fromOpenCodeEffort("ultra")).toBeUndefined();

    expect(parseOpenCodeEffortOptions([
      {
        id: "effort",
        options: [
          { value: "max" },
          { value: "none" },
          { value: "low" },
          { value: "default" },
          { value: "unknown_value" },
        ],
      },
    ])).toEqual(["", "off", "low", "max"]);
    expect(parseOpenCodeEffortOptions([{ id: "model", options: [] }])).toEqual([""]);
  });

  it("discovers models and per-model effort levels via ACP probe and caches results", async () => {
    const dir = await makeTempDir("oc-disc-");
    const mockCli = path.join(dir, "mock-opencode.mjs");
    await writeFile(mockCli, `#!${process.execPath}
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const efforts = {
  "openai/gpt-5.4": [{ value: "none" }, { value: "low" }, { value: "high" }, { value: "default" }],
  "anthropic/claude-sonnet-4-6": [{ value: "low" }, { value: "max" }, { value: "default" }],
  "local/no-thinking": [],
};
let deleted = false;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (req.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        sessionId: "ses_probe_1",
        configOptions: [
          {
            id: "model",
            currentValue: "openai/gpt-5.4",
            options: [
              { value: "openai/gpt-5.4", name: "GPT-5.4" },
              { value: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
              { value: "local/no-thinking", name: "No Thinking" },
            ],
          },
          { id: "effort", currentValue: "default", options: efforts["openai/gpt-5.4"] },
        ],
      },
    }) + "\\n");
  } else if (req.method === "session/set_config_option") {
    const vals = efforts[req.params.value] ?? [];
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        configOptions: vals.length ? [{ id: "effort", currentValue: "default", options: vals }] : [],
      },
    }) + "\\n");
  } else if (req.method === "session/delete") {
    deleted = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
  }
});
`);
    await chmod(mockCli, 0o755);

    const env = { ...process.env, OPENCODE_EXECUTABLE: mockCli, TAROBOT_MODEL_DISCOVERY: "1" };
    const catalog = await discoverOpenCodeModels(env, dir, true);
    expect(catalog.status).toBe("ready");
    expect(catalog.defaultModel).toBe("openai/gpt-5.4");
    expect(catalog.models).toEqual([
      { id: "openai/gpt-5.4", label: "GPT-5.4", provider: "openai", modelId: "gpt-5.4", efforts: ["", "off", "low", "high"] },
      { id: "anthropic/claude-sonnet-4-6", label: "Claude Sonnet 4.6", provider: "anthropic", modelId: "claude-sonnet-4-6", efforts: ["", "low", "max"] },
      { id: "local/no-thinking", label: "No Thinking", provider: "local", modelId: "no-thinking", efforts: [""] },
    ]);
  });

  it("deletes the probe session when ACP discovery times out after session/new", async () => {
    const dir = await makeTempDir("oc-disc-timeout-");
    const mockCli = path.join(dir, "mock-opencode.mjs");
    const deletedFile = path.join(dir, "deleted.txt");
    await writeFile(mockCli, `#!${process.execPath}
import fs from "node:fs";
import readline from "node:readline";
if (process.argv[2] !== "acp") process.exit(1);
const rl = readline.createInterface({ input: process.stdin });
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") reply(req.id, { protocolVersion: 1 });
  else if (req.method === "session/new") {
    reply(req.id, { sessionId: "ses_probe_hang", configOptions: [{ id: "model", currentValue: "openai/a", options: [{ value: "openai/a" }, { value: "openai/b" }] }] });
  } else if (req.method === "session/delete") {
    fs.writeFileSync(${JSON.stringify(deletedFile)}, req.params.sessionId);
    reply(req.id, {});
  }
  // session/set_config_option never answers, so discovery hits its timeout.
});
`);
    await chmod(mockCli, 0o755);

    await discoverOpenCodeModels({ ...process.env, OPENCODE_EXECUTABLE: mockCli, TAROBOT_MODEL_DISCOVERY: "1" }, dir, true);
    expect(await readFile(deletedFile, "utf8")).toBe("ses_probe_hang");
  }, 30_000);

  it("falls back to `opencode models` when ACP probe fails and respects test hooks", async () => {
    const dir = await makeTempDir("oc-fallback-");
    const mockCli = path.join(dir, "mock-opencode-fallback.mjs");
    await writeFile(mockCli, `#!${process.execPath}
if (process.argv[2] === "acp") process.exit(1);
if (process.argv[2] === "models") {
  process.stdout.write("openai/gpt-5.4\\nanthropic/claude-opus-4-6\\ninvalid-line\\n");
  process.exit(0);
}
process.exit(1);
`);
    await chmod(mockCli, 0o755);

    const env = { ...process.env, OPENCODE_EXECUTABLE: mockCli, TAROBOT_MODEL_DISCOVERY: "1" };
    const catalog = await discoverOpenCodeModels(env, dir, true);
    expect(catalog).toEqual({
      status: "ready",
      models: [
        { id: "openai/gpt-5.4", provider: "openai", modelId: "gpt-5.4", efforts: [""] },
        { id: "anthropic/claude-opus-4-6", provider: "anthropic", modelId: "claude-opus-4-6", efforts: [""] },
      ],
    });

    let calls = 0;
    setOpenCodeCatalogReaderForTest(async () => {
      calls++;
      return { status: "no-models", models: [] };
    });
    const mocked = await discoverOpenCodeModels(env, dir, true);
    expect(mocked.status).toBe("no-models");
    expect(calls).toBe(1);
  });

  it("handles noisy stderr (>128KB) and full stdout flush on close in both ACP probe and `opencode models` fallback", async () => {
    const dir = await makeTempDir("oc-stderr-close-");
    const noisyAcp = path.join(dir, "mock-opencode-noisy-acp.mjs");
    await writeFile(noisyAcp, `#!${process.execPath}
import readline from "node:readline";
process.stderr.write("A".repeat(160 * 1024) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (req.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        sessionId: "ses_noisy",
        configOptions: [{ id: "model", currentValue: "openai/gpt-5.4", options: [{ value: "openai/gpt-5.4" }] }],
      },
    }) + "\\n");
  } else if (req.method === "session/delete") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
  }
});
`);
    await chmod(noisyAcp, 0o755);

    const acpCatalog = await discoverOpenCodeModels(
      { ...process.env, OPENCODE_EXECUTABLE: noisyAcp, TAROBOT_MODEL_DISCOVERY: "1" },
      dir,
      true,
    );
    expect(acpCatalog.status).toBe("ready");
    expect(acpCatalog.models.map((m) => m.id)).toEqual(["openai/gpt-5.4"]);

    const noisyModels = path.join(dir, "mock-opencode-noisy-models.mjs");
    await writeFile(noisyModels, `#!${process.execPath}
if (process.argv[2] === "acp") {
  process.exit(1);
} else if (process.argv[2] === "models") {
  process.stderr.write("B".repeat(160 * 1024) + "\\n");
  const lines = Array.from({ length: 400 }, (_, i) => "prov" + i + "/model-" + i).join("\\n") + "\\n";
  process.stdout.write(lines, () => process.exit(0));
} else {
  process.exit(1);
}
`);
    await chmod(noisyModels, 0o755);

    const fallbackCatalog = await discoverOpenCodeModels(
      { ...process.env, OPENCODE_EXECUTABLE: noisyModels, TAROBOT_MODEL_DISCOVERY: "1" },
      dir,
      true,
    );
    expect(fallbackCatalog.status).toBe("ready");
    expect(fallbackCatalog.models).toHaveLength(400);
    expect(fallbackCatalog.models[399]?.id).toBe("prov399/model-399");
  });
});

describe("OpenCode capabilities, permissions & brand icon", () => {
  it("reads OpenCode skills and MCP metadata while marking disabled servers", async () => {
    const root = await makeTempDir("oc-caps-");
    const home = path.join(root, "home");
    const configDir = path.join(home, ".config", "opencode");
    const workspace = path.join(root, "workspace");
    await mkdir(path.join(configDir, "skills", "deploy-check"), { recursive: true });
    await mkdir(path.join(workspace, ".opencode", "skills", "repo-lint"), { recursive: true });

    await writeFile(path.join(configDir, "skills", "deploy-check", "SKILL.md"), "---\nname: deploy-check\ndescription: Verify deploy readiness\n---\n");
    await writeFile(path.join(workspace, ".opencode", "skills", "repo-lint", "SKILL.md"), "---\nname: repo-lint\ndescription: Run repo lint\n---\n");
    await writeFile(path.join(configDir, "opencode.json"), JSON.stringify({
      mcp: {
        search_local: { type: "local", command: ["node", "search.js"], enabled: true },
        docs_remote: { type: "remote", url: "https://mcp.example.com" },
        disabled_one: { type: "local", command: ["node", "off.js"], enabled: false },
      },
    }));

    const stateDir = path.join(root, "bot-state");
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "opencode", workspacePath: workspace }));

    const caps = await readBotCapabilities(stateDir, {
      env: { HOME: home, OPENCODE_CONFIG_DIR: configDir },
    });

    const skills = caps.entries.filter((e) => e.kind === "skill");
    const mcps = caps.entries.filter((e) => e.kind === "mcp");
    expect(skills.map((s) => s.name)).toEqual(expect.arrayContaining(["deploy-check", "repo-lint"]));
    const searchMcp = mcps.find((m) => m.name === "search_local");
    const remoteMcp = mcps.find((m) => m.name === "docs_remote");
    const disabledMcp = mcps.find((m) => m.name === "disabled_one");
    expect(searchMcp).toMatchObject({ transport: "stdio", status: "configured" });
    expect(remoteMcp).toMatchObject({ transport: "http", status: "configured" });
    expect(disabledMcp).toMatchObject({ status: "disabled" });
  });

  it("parses opencode.jsonc comments and trailing commas without corrupting ,} or ,] inside string literals", async () => {
    const root = await makeTempDir("oc-jsonc-");
    const home = path.join(root, "home");
    const configDir = path.join(home, ".config", "opencode");
    const workspace = path.join(root, "workspace");
    await mkdir(configDir, { recursive: true });
    await mkdir(workspace, { recursive: true });

    await writeFile(path.join(configDir, "opencode.jsonc"), `{
  // Line comment before mcp block
  "mcp": {
    "keep,}name": {
      "type": "local",
      /* Block comment */
      "command": ["node", "-e", "console.log('{a,}', '[b, ]')"],
      "enabled": true, // trailing comma after boolean
    },
    "keep,]name": {
      "type": "remote",
      "url": "https://example.test/path",
    },
  },
}
`);

    const stateDir = path.join(root, "bot-state");
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "opencode", workspacePath: workspace }));

    const caps = await readBotCapabilities(stateDir, {
      env: { HOME: home, OPENCODE_CONFIG_DIR: configDir },
    });
    const mcpNames = caps.entries.filter((e) => e.kind === "mcp").map((e) => e.name);
    expect(mcpNames).toEqual(["keep,]name", "keep,}name"]);
  });

  it("exposes bypass and normal permissions without OS sandbox full-auto", () => {
    expect(permissionOptions("opencode").map((p) => p.id)).toEqual(["bypass", "normal"]);
    expect(resolveApprovalModeForEngine("opencode", "full-auto")).toBe("normal");
    expect(resolveApprovalModeForEngine("opencode", "bypass")).toBe("bypass");
    expect(renderApprovalModeStatus("opencode", "normal", "en")).toContain("OpenCode");
    expect(renderApprovalModeStatus("opencode", "bypass", "ja")).toContain("OpenCode");
  });

  it("resolves model brand from explicit model ID or falls back to opencode icon", () => {
    expect(resolveModelBrand({ engine: "opencode", model: "" })).toEqual({ brand: "opencode", source: "engine" });
    expect(resolveModelBrand({ engine: "opencode", model: "default" })).toEqual({ brand: "opencode", source: "engine" });
    expect(resolveModelBrand({ engine: "opencode", model: "openai/gpt-5.4" })).toEqual({ brand: "openai", source: "model" });
    expect(resolveModelBrand({ engine: "opencode", model: "anthropic/claude-opus-4-6" })).toEqual({ brand: "claude", source: "model" });
    expect(resolveModelBrand({ engine: "opencode", model: "custom/unknown-model" })).toBeUndefined();
  });
});
