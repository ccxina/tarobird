import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { removeTempRoot } from "./helpers/temp-files.js";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  applyEngineSelection,
  DEFAULT_MEETING_CONFIG,
  getEngineEffortValidationError,
  loadInstanceConfig,
  readValidatedConfigFile,
  updateInstanceConfig,
} from "../src/state/instance-config.js";
import { resolveDefaultCronTimezone } from "../src/state/cron-timezone.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getEngineEffortValidationError", () => {
  it.each([
    ["claude", "ultra", undefined, "Claude effort"],
    ["claude", "low", "claude-haiku-4-5-20251001", "does not support effort"],
    ["claude", "high", "claude-haiku-4-5", "does not support effort"],
    ["claude", "high", "claude-haiku-4.5", "does not support effort"],
    ["claude", "high", "us.anthropic.claude-haiku-4-5-20251001-v1:0", "does not support effort"],
    ["claude", "medium", "claude-haiku-4-5@20251001", "does not support effort"],
    ["claude", "low", "claude-3-5-haiku-20241022", "does not support effort"],
    ["claude", "low", "claude-3-haiku-20240307", "does not support effort"],
    ["claude", "low", "claude-haiku-3-5", "does not support effort"],
    ["kimi", "medium", undefined, "Kimi effort"],
    ["antigravity", "ultra", undefined, "Antigravity effort"],
    ["codex", "ultra", "gpt-5.6-luna", "selected Codex model"],
    ["codex", "max", "gpt-6.2-fixture-sol", "selected Codex model"],
    ["codex", "ultra", "gpt-6.2-fixture-sol", "selected Codex model"],
  ] as const)("rejects %s effort %s when unsupported", (engine, effort, model, message) => {
    expect(getEngineEffortValidationError(engine, effort, model)).toContain(message);
  });

  it.each([
    ["claude", "max", undefined],
    ["claude", "low", "haiku"],
    ["claude", "xhigh", "haiku"],
    ["claude", "max", "haiku[1m]"],
    ["claude", "xhigh", "claude-haiku-5-5"],
    ["claude", "max", "claude-haiku-5-5[1m]"],
    ["claude", "high", "claude-haiku-5.5"],
    ["claude", "medium", "claude-haiku-5"],
    ["kimi", "high", undefined],
    ["antigravity", "medium", undefined],
    ["antigravity", "xhigh", undefined],
    ["antigravity", "max", undefined],
    ["deepseek", "max", undefined],
    ["deepseek", "medium", undefined],
    ["deepseek", "off", undefined],
    ["codex", "ultra", "gpt-5.6-sol"],
    ["codex", "ultra", "gpt-6-astra"],
  ] as const)("accepts %s effort %s when supported", (engine, effort, model) => {
    expect(getEngineEffortValidationError(engine, effort, model)).toBeUndefined();
  });

  it("accepts persistent only on verified Codex models that offer it", () => {
    expect(getEngineEffortValidationError("codex", "persistent", "gpt-6.3-astra")).toBeUndefined();
    expect(getEngineEffortValidationError("codex", "persistent", " GPT-6.3-Astra ")).toBeUndefined();
    for (const model of ["gpt-6-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-luna", "gpt-5.5", "gpt-6.2-fixture-sol", undefined]) {
      expect.soft(getEngineEffortValidationError("codex", "persistent", model), String(model)).toContain("selected Codex model");
    }
  });

  it.each(["claude", "kimi", "antigravity", "deepseek", "pi", "omp", "opencode"] as const)("rejects persistent on %s", engine => {
    expect(getEngineEffortValidationError(engine, "persistent", engine === "claude" ? "claude-opus-5-5" : undefined)).toBeTruthy();
  });

  it.each(["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.3-astra"])("accepts max and ultra for %s", model => {
    expect.soft(getEngineEffortValidationError("codex", "max", model)).toBeUndefined();
    expect.soft(getEngineEffortValidationError("codex", "ultra", model)).toBeUndefined();
  });
});

describe("loadInstanceConfig", () => {
  it("loads DeepSeek without silently changing its engine or dynamic model defaults", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));
    try {
      await writeFile(
        path.join(root, "config.json"),
        JSON.stringify({ engine: "deepseek", model: "deepseek-official/deepseek-v4-flash", effort: "high" }) + "\n",
        "utf8",
      );
      await expect(loadInstanceConfig(root)).resolves.toMatchObject({
        engine: "deepseek",
        model: "deepseek-official/deepseek-v4-flash",
        effort: "high",
      });
    } finally {
      await removeTempRoot(root);
    }
  });

  it("loads Kimi and drops effort levels that its ACP protocol does not advertise", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await writeFile(
        path.join(root, "config.json"),
        JSON.stringify({ engine: "kimi", model: "kimi-k2.5", effort: "xhigh" }) + "\n",
        "utf8",
      );
      await expect(loadInstanceConfig(root)).resolves.toMatchObject({
        engine: "kimi",
        model: "kimi-k2.5",
        effort: undefined,
      });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Ignored incompatible effort xhigh"));
    } finally {
      await removeTempRoot(root);
    }
  });

  it("keeps supported Antigravity effort and drops unsupported extended levels", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await writeFile(
        path.join(root, "config.json"),
        JSON.stringify({ engine: "antigravity", model: "gemini-3.7-flash-high", effort: "high" }) + "\n",
        "utf8",
      );
      await expect(loadInstanceConfig(root)).resolves.toMatchObject({
        engine: "antigravity",
        model: "gemini-3.7-flash-high",
        effort: "high",
      });

      await writeFile(
        path.join(root, "config.json"),
        JSON.stringify({ engine: "antigravity", model: "gemini-3.7-flash-high", effort: "xhigh" }) + "\n",
        "utf8",
      );
      await expect(loadInstanceConfig(root)).resolves.toMatchObject({
        engine: "antigravity",
        effort: "xhigh",
      });
      await writeFile(
        path.join(root, "config.json"),
        JSON.stringify({ engine: "antigravity", effort: "ultra" }) + "\n",
        "utf8",
      );
      await expect(loadInstanceConfig(root)).resolves.toMatchObject({
        engine: "antigravity",
        effort: undefined,
      });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Antigravity supports only low, medium, high, xhigh, and max"));
    } finally {
      await removeTempRoot(root);
    }
  });

  it("loads Codex GPT-5.6 ultra effort without dropping it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));

    try {
      await writeFile(
        path.join(root, "config.json"),
        JSON.stringify({ engine: "codex", model: "gpt-5.6-terra", effort: "ultra" }) + "\n",
        "utf8",
      );

      await expect(loadInstanceConfig(root)).resolves.toMatchObject({
        engine: "codex",
        claudeChrome: false,
        model: "gpt-5.6-terra",
        effort: "ultra",
      });
    } finally {
      await removeTempRoot(root);
    }
  });

  it("drops a manually persisted extended effort when no compatible model is pinned", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await writeFile(
        path.join(root, "config.json"),
        JSON.stringify({ engine: "codex", effort: "max" }) + "\n",
        "utf8",
      );

      await expect(loadInstanceConfig(root)).resolves.toMatchObject({
        engine: "codex",
        claudeChrome: false,
        model: undefined,
        effort: undefined,
      });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Ignored incompatible effort max"));
    } finally {
      await removeTempRoot(root);
    }
  });

  it("returns defaults when config.json is missing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));

    try {
      await expect(loadInstanceConfig(root)).resolves.toEqual({
        engine: "codex",
        claudeChrome: false,
        locale: "en",
        verbosity: 1,
        budgetUsd: undefined,
        effort: undefined,
        model: undefined,
        codexServiceTier: undefined,
        timezone: resolveDefaultCronTimezone(),
        resume: undefined,
        workspacePath: undefined,
        workspaceProfiles: [],
        groupMode: {
          enabled: true,
          allowedChatIds: [],
          listenAllChatIds: [],
        },
        meeting: DEFAULT_MEETING_CONFIG,
      });
    } finally {
      await removeTempRoot(root);
    }
  });

  it("logs and falls back to defaults for malformed config", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await writeFile(path.join(root, "config.json"), "{bad json\n", "utf8");

      await expect(loadInstanceConfig(root)).resolves.toEqual({
        engine: "codex",
        claudeChrome: false,
        locale: "en",
        verbosity: 1,
        budgetUsd: undefined,
        effort: undefined,
        model: undefined,
        codexServiceTier: undefined,
        timezone: resolveDefaultCronTimezone(),
        resume: undefined,
        workspacePath: undefined,
        workspaceProfiles: [],
        groupMode: {
          enabled: true,
          allowedChatIds: [],
          listenAllChatIds: [],
        },
        meeting: DEFAULT_MEETING_CONFIG,
      });
      expect(errorSpy).toHaveBeenCalledOnce();
    } finally {
      await removeTempRoot(root);
    }
  });

  it("logs and falls back to defaults for non-object config", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await writeFile(path.join(root, "config.json"), "null\n", "utf8");

      await expect(loadInstanceConfig(root)).resolves.toEqual({
        engine: "codex",
        claudeChrome: false,
        locale: "en",
        verbosity: 1,
        budgetUsd: undefined,
        effort: undefined,
        model: undefined,
        codexServiceTier: undefined,
        timezone: resolveDefaultCronTimezone(),
        resume: undefined,
        workspacePath: undefined,
        workspaceProfiles: [],
        groupMode: {
          enabled: true,
          allowedChatIds: [],
          listenAllChatIds: [],
        },
        meeting: DEFAULT_MEETING_CONFIG,
      });
      expect(errorSpy).toHaveBeenCalledOnce();
    } finally {
      await removeTempRoot(root);
    }
  });

  it("keeps valid fields and drops only the invalid ones when one field fails the schema", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await writeFile(
        path.join(root, "config.json"),
        JSON.stringify({
          engine: "claude",
          claudeChrome: true,
          locale: "zh",
          budgetUsd: "5", // invalid: must be a positive number
          model: "opus[1m]",
          groupMode: {
            enabled: true,
            allowedChatIds: [-100123],
            listenAllChatIds: [],
          },
          customFutureField: { keep: true },
        }),
        "utf8",
      );

      const config = await loadInstanceConfig(root);

      // One poisoned field must not flip the engine to codex or empty the allowlist.
      expect(config.engine).toBe("claude");
      expect(config.claudeChrome).toBe(true);
      expect(config.locale).toBe("zh");
      expect(config.model).toBe("opus[1m]");
      expect(config.groupMode.allowedChatIds).toEqual([-100123]);
      expect(config.budgetUsd).toBeUndefined();

      expect(errorSpy).toHaveBeenCalledOnce();
      const logged = String(errorSpy.mock.calls[0]?.[0]);
      expect(logged).toContain("budgetUsd");
      expect(logged).toContain("dropped invalid field(s)");
    } finally {
      await removeTempRoot(root);
    }
  });

  it("salvages unknown passthrough fields alongside valid known fields", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await writeFile(
        path.join(root, "config.json"),
        JSON.stringify({
          engine: "antigravity",
          verbosity: "loud", // invalid
          timezone: "Asia/Shanghai",
          customFutureField: { keep: true },
        }),
        "utf8",
      );

      const salvaged = await readValidatedConfigFile(path.join(root, "config.json")) as Record<string, unknown>;
      expect(salvaged.engine).toBe("antigravity");
      expect(salvaged.timezone).toBe("Asia/Shanghai");
      expect(salvaged.verbosity).toBeUndefined(); // dropped
      expect(salvaged.customFutureField).toEqual({ keep: true }); // passthrough kept

      const config = await loadInstanceConfig(root);
      expect(config.engine).toBe("antigravity");
      expect(config.timezone).toBe("Asia/Shanghai");
      expect(config.verbosity).toBe(1); // dropped, falls back to default
      expect(errorSpy).toHaveBeenCalled();
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain("verbosity");
    } finally {
      await removeTempRoot(root);
    }
  });

  it("normalizes persisted config values", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));

    try {
      await writeFile(
        path.join(root, "config.json"),
        JSON.stringify({
          engine: "claude",
          claudeChrome: true,
          locale: "zh",
          verbosity: 2,
          budgetUsd: 10,
          effort: "high",
          model: " claude-sonnet ",
          codexServiceTier: "fast",
          timezone: "Asia/Shanghai",
          resume: {
            sessionId: "session-1",
            dirName: "project-dir",
            workspacePath: "/tmp/workspace",
          },
          workspacePath: " /tmp/current-workspace ",
          workspaceProfiles: [
            { name: "demo", path: "/tmp/demo", updatedAt: "2026-01-01T00:00:00.000Z" },
            { name: "demo", path: "/tmp/demo-new", updatedAt: "2026-01-02T00:00:00.000Z" },
            { name: "", path: "/tmp/ignored" },
          ],
          groupMode: {
            enabled: false,
            allowedChatIds: [-100123, -100123, 42.5],
            listenAllChatIds: [-100123, -100123, 42.5],
          },
        }),
        "utf8",
      );

      await expect(loadInstanceConfig(root)).resolves.toEqual({
        engine: "claude",
        claudeChrome: true,
        locale: "zh",
        verbosity: 2,
        budgetUsd: 10,
        effort: "high",
        model: "claude-sonnet",
        codexServiceTier: "fast",
        timezone: "Asia/Shanghai",
        resume: {
          sessionId: "session-1",
          dirName: "project-dir",
          workspacePath: "/tmp/workspace",
          symlinkPath: undefined,
        },
        workspacePath: "/tmp/current-workspace",
        workspaceProfiles: [
          { name: "demo", path: "/tmp/demo-new", updatedAt: "2026-01-02T00:00:00.000Z" },
        ],
        groupMode: {
          enabled: false,
          allowedChatIds: [-100123],
          listenAllChatIds: [],
        },
        meeting: DEFAULT_MEETING_CONFIG,
      });
    } finally {
      await removeTempRoot(root);
    }
  });

  it("rejects standard as a dead Codex service tier value", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await writeFile(path.join(root, "config.json"), JSON.stringify({ codexServiceTier: "standard" }), "utf8");

      await expect(loadInstanceConfig(root)).resolves.toEqual({
        engine: "codex",
        claudeChrome: false,
        locale: "en",
        verbosity: 1,
        budgetUsd: undefined,
        effort: undefined,
        model: undefined,
        codexServiceTier: undefined,
        timezone: resolveDefaultCronTimezone(),
        resume: undefined,
        workspacePath: undefined,
        workspaceProfiles: [],
        groupMode: {
          enabled: true,
          allowedChatIds: [],
          listenAllChatIds: [],
        },
        meeting: DEFAULT_MEETING_CONFIG,
      });
      expect(errorSpy).toHaveBeenCalledOnce();
    } finally {
      await removeTempRoot(root);
    }
  });
});

describe("updateInstanceConfig", () => {
  it("creates config.json and preserves existing fields across updates", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));

    try {
      await updateInstanceConfig(root, (config) => {
        config.engine = "claude";
        config.locale = "zh";
      });
      await updateInstanceConfig(root, (config) => {
        config.model = "claude-opus";
      });

      const persisted = JSON.parse(await readFile(path.join(root, "config.json"), "utf8")) as Record<string, unknown>;
      expect(persisted).toMatchObject({
        engine: "claude",
        locale: "zh",
        model: "claude-opus",
      });
    } finally {
      await removeTempRoot(root);
    }
  });

  it("preserves all fields across concurrent updates", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));

    try {
      await Promise.all(Array.from({ length: 20 }, async (_, index) => {
        await updateInstanceConfig(root, (config) => {
          config[`field${index}`] = index;
        });
      }));

      const persisted = JSON.parse(await readFile(path.join(root, "config.json"), "utf8")) as Record<string, unknown>;
      for (let index = 0; index < 20; index++) {
        expect(persisted[`field${index}`]).toBe(index);
      }
    } finally {
      await removeTempRoot(root);
    }
  });

  it("keeps config.json private after replacing an existing file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "telegram-instance-config-"));
    const configPath = path.join(root, "config.json");

    try {
      await writeFile(configPath, JSON.stringify({ engine: "codex" }), "utf8");
      await chmod(configPath, 0o644);

      await updateInstanceConfig(root, (config) => {
        config.locale = "zh";
      });

      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    } finally {
      await removeTempRoot(root);
    }
  });
});

describe("applyEngineSelection", () => {
  it("lets a fresh DeepSeek selection follow Harness model and effort defaults", () => {
    const config: Record<string, unknown> = {
      engine: "claude",
      model: "opus[1m]",
      effort: "xhigh",
    };

    const result = applyEngineSelection(config, "deepseek");

    expect(result).toEqual({ clearedModel: true, enabledFullAuto: false });
    expect(config).toMatchObject({ engine: "deepseek" });
    expect(config.model).toBeUndefined();
    expect(config.effort).toBeUndefined();
  });

  it("follows native Kimi effort defaults and clears another engine's overrides", () => {
    const config: Record<string, unknown> = {
      engine: "claude",
      model: "opus[1m]",
      effort: "xhigh",
    };

    const result = applyEngineSelection(config, "kimi");

    expect(result).toEqual({ clearedModel: true, enabledFullAuto: false });
    expect(config).toMatchObject({ engine: "kimi", approvalMode: "full-auto" });
    expect(config.effort).toBeUndefined();
    expect(config.model).toBeUndefined();
  });

  it("does not carry another engine's unacknowledged bypass mode into Kimi auto", () => {
    const config: Record<string, unknown> = {
      engine: "claude",
      approvalMode: "bypass",
    };

    applyEngineSelection(config, "kimi");

    expect(config).toMatchObject({
      engine: "kimi",
      approvalMode: "full-auto",
    });
    expect(config.kimiAutoNeverAskAcknowledged).toBeUndefined();
  });

  it("preserves a valid Kimi effort when Kimi is reselected", () => {
    const config: Record<string, unknown> = { engine: "kimi", effort: "max", model: "kimi-k2.5" };
    applyEngineSelection(config, "kimi");
    expect(config).toMatchObject({ engine: "kimi", effort: "max", model: "kimi-k2.5" });
  });

  it("does not pin a Kimi effort on creation or reselection without an override", () => {
    const config: Record<string, unknown> = {};
    applyEngineSelection(config, "kimi");
    expect(config.effort).toBeUndefined();
    applyEngineSelection(config, "kimi");
    expect(config.effort).toBeUndefined();
  });

  it("applies the Claude default model and effort when selecting Claude for a fresh config", () => {
    const config: Record<string, unknown> = {};

    const result = applyEngineSelection(config, "claude");

    expect(result).toEqual({ clearedModel: false, enabledFullAuto: false });
    expect(config).toMatchObject({
      engine: "claude",
      model: "claude-opus-5-5[1m]",
      effort: "xhigh",
    });
  });

  it("replaces incompatible model overrides with the Claude defaults when switching to Claude", () => {
    const config: Record<string, unknown> = {
      engine: "codex",
      model: "gpt-5.4",
      effort: "medium",
      codexServiceTier: "fast",
    };

    const result = applyEngineSelection(config, "claude");

    expect(result).toEqual({ clearedModel: true, enabledFullAuto: false });
    expect(config).toMatchObject({
      engine: "claude",
      model: "claude-opus-5-5[1m]",
      effort: "xhigh",
    });
    expect(config.codexServiceTier).toBeUndefined();
  });

  it("preserves an existing Claude model override while filling a missing default effort", () => {
    const config: Record<string, unknown> = {
      engine: "claude",
      model: "sonnet[1m]",
    };

    const result = applyEngineSelection(config, "claude");

    expect(result).toEqual({ clearedModel: false, enabledFullAuto: false });
    expect(config).toMatchObject({
      engine: "claude",
      model: "sonnet[1m]",
      effort: "xhigh",
    });
  });

  it("pins the Codex default effort when selecting Codex, so it cannot drift with ~/.codex/config.toml", () => {
    const config: Record<string, unknown> = {};

    const result = applyEngineSelection(config, "codex");

    expect(result).toEqual({ clearedModel: false, enabledFullAuto: false });
    expect(config).toMatchObject({
      engine: "codex",
      effort: "xhigh",
    });
    // The codex model deliberately keeps following the engine's own default.
    expect(config.model).toBeUndefined();
  });

  it("pins the Codex effort when switching from Claude, but preserves a custom effort on re-selecting Codex", () => {
    const fromClaude: Record<string, unknown> = { engine: "claude", model: "opus[1m]", effort: "max" };
    applyEngineSelection(fromClaude, "codex");
    expect(fromClaude.effort).toBe("xhigh");

    const reselect: Record<string, unknown> = { engine: "codex", effort: "medium" };
    applyEngineSelection(reselect, "codex");
    expect(reselect.effort).toBe("medium");
  });

  it("defaults fresh engine selections to unsafe bypass, including Antigravity", () => {
    const config: Record<string, unknown> = {
      engine: "codex",
      model: "gpt-5.4",
      codexServiceTier: "fast",
    };

    const result = applyEngineSelection(config, "antigravity");

    expect(result).toEqual({ clearedModel: true, enabledFullAuto: false });
    expect(config).toMatchObject({
      engine: "antigravity",
      approvalMode: "bypass",
    });
    expect(config.model).toBeUndefined();
    expect(config.codexServiceTier).toBeUndefined();
    expect(config.effort).toBeUndefined();
  });

  it("preserves only Antigravity-compatible effort when reselecting that engine", () => {
    const valid: Record<string, unknown> = { engine: "antigravity", effort: "high" };
    applyEngineSelection(valid, "antigravity");
    expect(valid.effort).toBe("high");

    const invalid: Record<string, unknown> = { engine: "antigravity", effort: "ultra" };
    applyEngineSelection(invalid, "antigravity");
    expect(invalid.effort).toBeUndefined();
  });

  it.each(["codex", "antigravity"])("preserves explicit normal approvals when selecting Antigravity from %s", previousEngine => {
    const config: Record<string, unknown> = {
      engine: previousEngine,
      approvalMode: "normal",
    };

    const result = applyEngineSelection(config, "antigravity");

    expect(result).toEqual({ clearedModel: false, enabledFullAuto: false });
    expect(config.approvalMode).toBe("normal");
  });

  it("does not downgrade Antigravity bypass mode when preserving an unsafe YOLO choice", () => {
    const config: Record<string, unknown> = {
      engine: "codex",
      approvalMode: "bypass",
    };

    const result = applyEngineSelection(config, "antigravity");

    expect(result).toEqual({ clearedModel: false, enabledFullAuto: false });
    expect(config.approvalMode).toBe("bypass");
  });
});

describe("meeting config is off by default", () => {
  it("defaults to disabled with sane values", () => {
    expect(DEFAULT_MEETING_CONFIG.enabled).toBe(false);
    expect(DEFAULT_MEETING_CONFIG.respondIn).toBe("meeting");
    expect(DEFAULT_MEETING_CONFIG.transcriptKeep).toBe(200);
  });
});
