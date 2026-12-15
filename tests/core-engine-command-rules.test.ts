// Migrated for issue #48 from tests/telegram-simple-commands.test.ts. The retired
// Telegram command implementation duplicated the shared model/effort/fast rules;
// these cases assert the same rules through the Core command handler (default
// compatibility channel profile, explicit English locale) that the App also uses.
// Rules already asserted by tests/core-service-compat.test.ts are recorded as
// "covered" in disposition.json instead of being repeated here.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { handleCoreMessage } from "../src/core/message-handler.js";
import { stableCoreNumericId } from "../src/core/message-normalizer.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import { discoverDeepSeekModels } from "../src/runtime/deepseek-model-discovery.js";
vi.mock("../src/runtime/deepseek-model-discovery.js", () => ({ discoverDeepSeekModels: vi.fn() }));
import { SessionStore } from "../src/state/session-store.js";
import { fakeChannel, fakeLarkMessage, type FakeLarkChannel } from "./helpers/core-compat-fixtures.js";

function markdownReplies(channel: FakeLarkChannel): string[] {
  return (channel.send.mock.calls as unknown[][])
    .map((call) => (call[1] as { markdown?: unknown } | undefined)?.markdown)
    .filter((value): value is string => typeof value === "string");
}

async function readConfig(stateDir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path.join(stateDir, "config.json"), "utf8")) as Record<string, unknown>;
}

/** Runs local commands against one instance config and returns what was replied. */
async function withCommandInstance(
  config: Record<string, unknown>,
  run: (send: (text: string) => Promise<string[]>, stateDir: string) => Promise<void>,
): Promise<void> {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "core-engine-command-rules-"));
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ locale: "en", ...config }) + "\n", "utf8");
  const bridge = {
    checkAccess: vi.fn(async () => ({ kind: "allow" as const })),
    handleAuthorizedMessage: vi.fn(async () => ({ text: "should not run" })),
  };
  let sequence = 0;
  const send = async (text: string): Promise<string[]> => {
    const channel = fakeChannel();
    sequence += 1;
    await handleCoreMessage({
      channel,
      bridge,
      runtime: createCoreServiceRuntime(),
      stateDir,
      message: fakeLarkMessage({ messageId: `om_command_${sequence}`, content: text }),
    });
    return markdownReplies(channel);
  };

  try {
    await run(send, stateDir);
    // Local commands never reach the engine.
    expect(bridge.handleAuthorizedMessage).not.toHaveBeenCalled();
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
}

describe("shared engine command rules", () => {
  it("does not claim Pi enabled sandboxed YOLO or silently change its existing permissions", async () => {
    await withCommandInstance({ engine: "pi", approvalMode: "bypass" }, async (send, stateDir) => {
      expect((await send("/yolo on")).join("\n")).toContain("Pi does not provide sandboxed full-auto");
      expect((await readConfig(stateDir)).approvalMode).toBe("bypass");
      await send("/yolo off");
      expect((await readConfig(stateDir)).approvalMode).toBe("normal");
    });
  });

  it("preserves the complete ordered Codex model choices after adapter retirement", async () => {
    await withCommandInstance({ engine: "codex" }, async (send) => {
      expect((await send("/model")).join("\n")).toBe([
        "Current model: default", "Choose a model with /model <name>:",
        "/model gpt-6-astra", "/model gpt-6.3-astra", "/model gpt-6.2-sol", "/model gpt-6.2-astra", "/model gpt-6.1-terra",
        "/model gpt-6.1-sol", "/model gpt-6-sol", "/model gpt-6-luna",
        "/model gpt-5.6-sol", "/model gpt-5.6-terra", "/model gpt-5.6-luna", "/model gpt-5.5", "/model off",
        "Astra/Sol/Terra support max and ultra; Luna supports max but not ultra.",
      ].join("\n"));
    });
  });
  it("rejects GPT-6 Luna when the existing effort is ultra without changing config", async () => {
    await withCommandInstance({ engine: "codex", model: "gpt-6.1-sol", effort: "ultra" }, async (send, stateDir) => {
      expect((await send("/model gpt-6-luna")).join("\n")).toContain("ultra");
      expect(await readConfig(stateDir)).toMatchObject({ model: "gpt-6.1-sol", effort: "ultra" });
    });
  });

  it.each(["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.3-astra"])("sets max and ultra for %s through slash commands", async model => {
    await withCommandInstance({ engine: "codex", codexServiceTier: "fast" }, async (send, stateDir) => {
      await send(`/model ${model}`);
      await send("/effort max");
      expect.soft(await readConfig(stateDir)).toMatchObject({ model, effort: "max", codexServiceTier: "fast" });
      await send("/effort ultra");
      const saved = await readConfig(stateDir);
      expect(saved).toMatchObject({ model, effort: "ultra", codexServiceTier: "fast" });
      await send("/model gpt-6-luna");
      await send("/model gpt-6.2-fixture-sol");
      expect(await readConfig(stateDir)).toEqual(saved);
    });
  });

  it("sets persistent only on GPT-6.3-Astra and keeps it when switching would drop it", async () => {
    await withCommandInstance({ engine: "codex" }, async (send, stateDir) => {
      await send("/model gpt-6-astra");
      expect((await send("/effort persistent")).join("\n")).toContain("persistent");
      expect(await readConfig(stateDir)).not.toHaveProperty("effort", "persistent");
      await send("/model gpt-6.3-astra");
      await send("/effort persistent");
      const saved = await readConfig(stateDir);
      expect(saved).toMatchObject({ model: "gpt-6.3-astra", effort: "persistent" });
      await send("/model gpt-6-astra");
      await send("/model gpt-6.2-fixture-sol");
      await send("/model off");
      expect(await readConfig(stateDir)).toEqual(saved);
      await send("/effort ultra");
      expect(await readConfig(stateDir)).toMatchObject({ model: "gpt-6.3-astra", effort: "ultra" });
    });
  });

  it.each(["claude", "kimi", "antigravity"] as const)("refuses /effort persistent on %s", async engine => {
    await withCommandInstance({ engine }, async (send, stateDir) => {
      const before = await readConfig(stateDir);
      await send("/effort persistent");
      expect(await readConfig(stateDir)).toEqual(before);
    });
  });

  it("appends the Claude-only budget note to /usage on non-Claude engines with a budget set", async () => {
    await withCommandInstance({ engine: "codex", budgetUsd: 25 }, async (send) => {
      expect((await send("/usage")).join("\n")).toContain(
        "Note: Codex/Antigravity engines do not report dollar cost; the budget cap currently only takes effect on Claude.",
      );
    });
  });

  it("keeps /usage note-free when the engine is Claude or no budget is configured", async () => {
    // Claude engine with a budget: the cap is real, no note.
    await withCommandInstance({ engine: "claude", budgetUsd: 25 }, async (send) => {
      expect((await send("/usage")).join("\n")).not.toContain("budget cap");
    });
    // Codex engine without a budget: nothing to warn about (compatibility
    // profile; the App profile always notes Codex's missing dollar telemetry).
    await withCommandInstance({ engine: "codex" }, async (send) => {
      expect((await send("/usage")).join("\n")).not.toContain("budget cap");
    });
  });

  it("validates DeepSeek slash commands against the catalog and distinguishes off from default", async () => {
    vi.mocked(discoverDeepSeekModels).mockResolvedValue({ status: "ready", defaultModel: "a/org/model", models: [{ id: "a/org/model", provider: "a", modelId: "org/model", label: "Shared", efforts: ["", "off", "medium"] }] });
    await withCommandInstance({ engine: "deepseek", model: "a/org/model", effort: "medium" }, async (send, stateDir) => {
      await send("/effort high"); expect((await readConfig(stateDir)).effort).toBe("medium");
      await send("/effort off"); expect((await readConfig(stateDir)).effort).toBe("off");
      await send("/model missing"); expect((await readConfig(stateDir)).model).toBe("a/org/model");
      await send("/effort default"); expect((await readConfig(stateDir)).effort).toBeUndefined();
      await send("/model default"); expect((await readConfig(stateDir)).model).toBeUndefined();
      expect((await send("/model")).join("\n")).toContain("a/org/model");
      vi.mocked(discoverDeepSeekModels).mockResolvedValue({ status: "unavailable", models: [] });
      await send("/effort off"); expect((await readConfig(stateDir)).effort).toBeUndefined();
    });
  });

  it("rejects Kimi effort values outside the live ACP range", async () => {
    await withCommandInstance({ engine: "kimi", effort: "high" }, async (send, stateDir) => {
      expect(await send("/effort xhigh")).toContain("Kimi effort supports only low, high, max, or off.");
      expect((await readConfig(stateDir)).effort).toBe("high");
    });
  });

  it("rejects switching an ultra instance to GPT-5.6 Luna", async () => {
    await withCommandInstance({ engine: "codex", model: "gpt-5.6-sol", effort: "ultra" }, async (send, stateDir) => {
      expect(await send("/model gpt-5.6-luna")).toContain(
        "gpt-5.6-luna supports up to max, which is incompatible with current effort ultra; change /effort first.",
      );
      expect(await readConfig(stateDir)).toMatchObject({ model: "gpt-5.6-sol", effort: "ultra" });
    });
  });

  it("rejects Claude /effort ultra without changing config", async () => {
    await withCommandInstance({ engine: "claude" }, async (send, stateDir) => {
      expect(await send("/effort ultra")).toContain("Claude does not support ultra; use max for its highest effort.");
      expect((await readConfig(stateDir)).effort).toBeUndefined();
    });
  });

  it.each(["high", "xhigh", "max"])("sets Antigravity effort %s supported by the agy startup flag", async (effort) => {
    await withCommandInstance({ engine: "antigravity" }, async (send, stateDir) => {
      expect(await send(`/effort ${effort}`)).toContain(`Effort set to ${effort}.`);
      expect((await readConfig(stateDir)).effort).toBe(effort);
    });
  });

  it("refuses conflicting Antigravity presets in both slash commands and allows an explicit repair", async () => {
    await withCommandInstance({ engine: "antigravity", model: "gemini-3.8-flash-high", effort: "high" }, async (send, stateDir) => {
      expect((await send("/effort low")).join("\n")).toContain("incompatible");
      expect(await readConfig(stateDir)).toMatchObject({ model: "gemini-3.8-flash-high", effort: "high" });
      expect((await send("/model gemini-3.8-flash-low")).join("\n")).toContain("incompatible");
      expect(await readConfig(stateDir)).toMatchObject({ model: "gemini-3.8-flash-high", effort: "high" });
      await send("/effort default");
      await send("/model gemini-3.8-flash-low");
      await send("/effort low");
      expect(await readConfig(stateDir)).toMatchObject({ model: "gemini-3.8-flash-low", effort: "low" });
    });
  });

  it("discloses extra cost before enabling Claude /fast and rejects unsupported Ultrafast and non-speed engines", async () => {
    await withCommandInstance({ engine: "claude" }, async (send, stateDir) => {
      const prompt = (await send("/fast on")).join("\n");
      expect(prompt).toContain("No setting was changed yet");
      expect(prompt).toContain("/fast on confirm");
      expect((await readConfig(stateDir)).claudeFastMode).toBeUndefined();

      expect((await send("/fast on confirm")).join("\n")).toContain("Claude Fast Mode enabled");
      expect((await readConfig(stateDir)).claudeFastMode).toBe(true);
      expect((await send("/fast status")).join("\n")).toContain("Claude Fast Mode: on");
      expect((await send("/fast ultrafast")).join("\n")).toContain("does not offer an Ultrafast tier");
      expect((await send("/fast off")).join("\n")).toContain("Claude Fast Mode disabled.");
      expect((await readConfig(stateDir)).claudeFastMode).toBe(false);
    });
    await withCommandInstance({ engine: "kimi" }, async (send, stateDir) => {
      expect((await send("/fast on")).join("\n")).toContain("does not offer a native Fast Mode");
      expect((await readConfig(stateDir)).codexServiceTier).toBeUndefined();
      expect((await readConfig(stateDir)).claudeFastMode).toBeUndefined();
    });
  });

  it("overrides inherited CODEX_HOME/config.toml Fast mode via /fast off without editing the global CLI file", async () => {
    const prevCodexHome = process.env.CODEX_HOME;
    const codexHome = await mkdtemp(path.join(os.tmpdir(), "codex-home-inherited-fast-"));
    const tomlPath = path.join(codexHome, "config.toml");
    const originalToml = 'model = "gpt-6.2-sol"\nservice_tier = "fast"\n';
    await writeFile(tomlPath, originalToml, "utf8");
    process.env.CODEX_HOME = codexHome;
    try {
      await withCommandInstance({ engine: "codex" }, async (send, stateDir) => {
        expect((await send("/fast status")).join("\n")).toContain("Codex Fast Mode: on");
        expect((await send("/fast off")).join("\n")).toContain("Codex Fast Mode disabled.");
        expect((await readConfig(stateDir)).codexServiceTier).toBe("default");
        expect((await send("/fast status")).join("\n")).toContain("Codex Fast Mode: off");
        expect(await readFile(tomlPath, "utf8")).toBe(originalToml);
      });
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      await rm(codexHome, { recursive: true, force: true });
    }
  });

  it("disables Codex fast mode through /fast off", async () => {
    const prevCodexHome = process.env.CODEX_HOME;
    const codexHome = await mkdtemp(path.join(os.tmpdir(), "codex-home-empty-"));
    process.env.CODEX_HOME = codexHome;
    try {
      await withCommandInstance({ engine: "codex", codexServiceTier: "fast" }, async (send, stateDir) => {
        expect(await send("/fast off")).toContain("Codex Fast Mode disabled.");
        expect((await readConfig(stateDir)).codexServiceTier).toBeUndefined();
      });
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      await rm(codexHome, { recursive: true, force: true });
    }
  });

  it("keeps malformed /fast commands local instead of forwarding them to the engine", async () => {
    await withCommandInstance({ engine: "codex" }, async (send, stateDir) => {
      expect(await send("/fast on extra")).toContain("Usage: /fast [on|off|status]");
      expect((await readConfig(stateDir)).codexServiceTier).toBeUndefined();
    });
  });

  it("explains Kimi's provider-defined model IDs on bare /model", async () => {
    await withCommandInstance({ engine: "kimi", model: "moonshot-v1" }, async (send) => {
      expect((await send("/model")).join("\n")).toContain(
        "Kimi validates the exact model ID through ACP when the next turn starts.",
      );
    });
  });

  it("rejects multi-token /model values for Codex before they can break startup", async () => {
    await withCommandInstance({ engine: "codex" }, async (send, stateDir) => {
      expect(await send("/model foo bar")).toContain("Usage: /model <single-token-name|off>");
      expect((await readConfig(stateDir)).model).toBeUndefined();
    });
  });

  async function expectStatusSessionLine(engine: string, sessionId: string, line: string): Promise<void> {
    await withCommandInstance({ engine }, async (_send, stateDir) => {
      await new SessionStore(path.join(stateDir, "session.json")).upsert({
        telegramChatId: stableCoreNumericId("lark:oc_chat"),
        conversationKey: "lark:oc_chat",
        codexSessionId: sessionId,
        status: "idle",
        updatedAt: "2026-04-10T00:00:00.000Z",
      });
      const channel = fakeChannel();
      await handleCoreMessage({
        channel,
        bridge: {
          checkAccess: vi.fn(async () => ({ kind: "allow" as const })),
          handleAuthorizedMessage: vi.fn(async () => ({ text: "should not run" })),
        },
        runtime: createCoreServiceRuntime(),
        stateDir,
        message: fakeLarkMessage({ messageId: `om_status_${engine}`, content: "/status" }),
      });

      const rendered = JSON.stringify(channel.send.mock.calls);
      expect(rendered).toContain(`Engine: ${engine}`);
      expect(rendered).toContain("Session bound: yes");
      expect(rendered).toContain(line);
    });
  }

  it("includes the current Antigravity conversation id in /status when available", async () => {
    await expectStatusSessionLine(
      "antigravity",
      "fdfc8ab1-7936-4599-98b0-d8ba2593c250",
      "Current conversation: fdfc8ab1-7936-4599-98b0-d8ba2593c250",
    );
  });

  it("includes the current Pi session id in /status when available", async () => {
    await expectStatusSessionLine("pi", "pi-session-123", "Current Pi session: pi-session-123");
  });

  it("includes the current Kimi session id in /status when available", async () => {
    await expectStatusSessionLine("kimi", "kimi-session-123", "Current Kimi session: kimi-session-123");
  });
});
