import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BotManager } from "../src/hub/bot-manager.js";
import { HubServer } from "../src/hub/server.js";
import { attachGateway } from "../src/gateway/service.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import { botInstructionsPath, readBotPersona, replaceBotPersona, withBotInstructions, writeBotInstructions } from "../src/runtime/bot-instructions.js";
import { discoverDeepSeekModels } from "../src/runtime/deepseek-model-discovery.js";
import { loadInstanceConfig } from "../src/state/instance-config.js";
import {
  collectNewBotWorkspaceChoices,
  normalizeWorkspaceKey,
  otherBotsUsingWorkspace,
  privateWorkspaceOwners,
} from "../client/src/new-bot-workspace.js";
import type { Bot } from "../client/src/connection.js";
import type { SavedWorkspace } from "../src/client-protocol/saved-workspaces.js";

vi.mock(import("../src/runtime/deepseek-model-discovery.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  discoverDeepSeekModels: vi.fn(),
}));

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("timed_out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("new Bot workspace picker helpers", () => {
  const bots: Bot[] = [
    { id: "bot_codex", name: "Codex Bot", engine: "codex", model: "", effort: "", online: 1, workspacePath: "/srv/projects/app/" },
    { id: "bot_dsh", name: "DeepSeek Bot", engine: "deepseek", model: "", effort: "", online: 1, workspacePath: "/srv/projects/app" },
    { id: "bot_solo", name: "Solo Bot", engine: "claude", model: "", effort: "", online: 1, workspacePath: "/srv/projects/notes" },
    { id: "bot_worker", name: "Hidden Worker", engine: "codex", model: "", effort: "", online: 1, role: "worker", workspacePath: "/srv/projects/app" },
    { id: "bot_deleted", name: "Deleted Bot", engine: "codex", model: "", effort: "", online: 0, deletedAt: 1, workspacePath: "/srv/projects/app" },
  ];
  const saved: SavedWorkspace[] = [
    { id: "ws_1", name: "Main App", path: "/srv/projects/app", exists: true, createdAt: 1, lastUsedAt: 2 },
    { id: "ws_2", name: "Missing Dir", path: "/srv/projects/gone", exists: false, createdAt: 1, lastUsedAt: 1 },
    { id: "ws_3", name: "Docs", path: "/srv/projects/docs", exists: true, createdAt: 1, lastUsedAt: 1 },
  ];

  it("normalizes trailing slashes and Windows drive casing", () => {
    expect(normalizeWorkspaceKey("/srv/projects/app///")).toBe("/srv/projects/app");
    expect(normalizeWorkspaceKey("/")).toBe("/");
    expect(normalizeWorkspaceKey("C:/Work/Repo/")).toBe("c:\\work\\repo");
    expect(normalizeWorkspaceKey("C:\\")).toBe("c:\\");
    expect(normalizeWorkspaceKey("   ")).toBe("");
  });

  it.each([
    { root: "/", seen: "/srv/project", alternate: "/srv/tmp/../project", key: "/srv/project" },
    { root: "/", seen: "/srv/Project", alternate: "//srv/./Project/", key: "/srv/Project" },
    { root: "C:\\", seen: "C:\\Work\\Project", alternate: "c:/Work/./Project/", key: "c:\\work\\project" },
    { root: "C:\\", seen: "C:\\Work\\Project", alternate: "\\Work\\Temp\\..\\Project", key: "c:\\work\\project" },
    { root: "C:\\", seen: "\\\\lab\\Shared\\project", alternate: "//LAB/Shared/temp/../PROJECT/", key: "\\\\lab\\shared\\project" },
  ])("matches $alternate against $seen using host root $root", ({ root, seen, alternate, key }) => {
    const existing = { ...bots[0]!, workspacePath: seen };
    expect(normalizeWorkspaceKey(alternate, root)).toBe(key);
    expect(otherBotsUsingWorkspace([existing], alternate, root)).toEqual([existing]);
    const choices = collectNewBotWorkspaceChoices([existing], [{ ...saved[0]!, path: alternate }], root, new Map());
    expect(choices.saved[0]?.bots).toEqual([existing]);
    expect(choices.fromBots).toEqual([]);
  });

  it("keeps POSIX case and literal backslashes distinct, without probing the filesystem", () => {
    expect(otherBotsUsingWorkspace(bots, "/srv/projects/APP", "/")).toEqual([]);
    expect(normalizeWorkspaceKey("/srv/project\\notes", "/")).toBe("/srv/project\\notes");
    expect(normalizeWorkspaceKey("//lab/Shared/Project", "/")).toBe("/lab/Shared/Project");
    expect(normalizeWorkspaceKey("relative/project", "/")).toBe("");
  });

  it("finds active non-worker Bots sharing a workspace path and deduplicates saved vs Bot choices", () => {
    expect(otherBotsUsingWorkspace(bots, "/srv/projects/app").map((b) => b.name)).toEqual(["Codex Bot", "DeepSeek Bot"]);
    expect(otherBotsUsingWorkspace(bots, "")).toEqual([]);

    const choices = collectNewBotWorkspaceChoices(bots, saved, "/", new Map());
    expect(choices.saved.map((item) => ({ name: item.name, bots: item.bots.map((b) => b.name) }))).toEqual([
      { name: "Main App", bots: ["Codex Bot", "DeepSeek Bot"] },
      { name: "Docs", bots: [] },
    ]);
    expect(choices.fromBots.map((item) => ({ name: item.name, path: item.path, bots: item.bots.map((b) => b.name) }))).toEqual([
      { name: "notes", path: "/srv/projects/notes", bots: ["Solo Bot"] },
    ]);
  });
});

describe("multi-engine Bots sharing one project workspace", () => {
  it("creates Codex and DeepSeek Bots on one shared folder, preserves separate instructions/personas, and runs conversations independently", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "shared-ws-multi-engine-"));
    const sharedProject = path.join(root, "shared-project");
    await mkdir(sharedProject, { recursive: true });
    await writeFile(path.join(sharedProject, "README.md"), "# Shared Project\n");

    const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    const manager = new BotManager(
      hub.store,
      path.join(root, "hub"),
      {
        entrypoint: path.resolve("tests/fixtures/managed-bot-worker.mjs"),
        env: { ...process.env, CODEX_EXECUTABLE: process.execPath, DSH_EXECUTABLE: process.execPath, DSH_HOME: root },
      },
      () => hub.instanceUrl,
      async () => {},
    );
    vi.spyOn(manager as unknown as { launch: () => void }, "launch").mockImplementation(() => {});
    vi.mocked(discoverDeepSeekModels).mockResolvedValue({
      status: "ready",
      defaultModel: "deepseek/test-model",
      models: [{ id: "deepseek/test-model", provider: "deepseek", modelId: "test-model", label: "Test Model", efforts: ["", "medium"] }],
    });

    let codexGateway: Awaited<ReturnType<typeof attachGateway>> | undefined;
    let deepseekGateway: Awaited<ReturnType<typeof attachGateway>> | undefined;
    try {
      const codexBot = await manager.create("owner", {
        requestId: "req_codex_shared",
        name: "Codex Reviewer",
        engine: "codex",
        model: "gpt-6-astra",
        effort: "high",
        workspace: `${sharedProject}${path.sep}`,
      });
      const deepseekBot = await manager.create("owner", {
        requestId: "req_deepseek_shared",
        name: "DeepSeek Architect",
        engine: "deepseek",
        model: "deepseek/test-model",
        effort: "",
        workspace: sharedProject,
      });
      const privateBot = await manager.create("owner", {
        requestId: "req_private_default",
        name: "Private Bot",
        engine: "codex",
        model: "gpt-6-astra",
        effort: "high",
        workspace: "",
      });

      const catalog = await manager.catalog(undefined, undefined, { includeWorkspaceMetadata: true, deferDeepseek: true });
      const directoryBots = await hub.store.bots("owner");
      const privatePath = path.join(root, "hub", "bots", privateBot.id, "workspace");
      const privateEntry = directoryBots.find((bot) => bot.id === privateBot.id)!;
      expect(catalog.managedPrivateWorkspaces).toContainEqual({ botId: privateBot.id, path: privatePath });
      expect((await manager.catalog(undefined, undefined, { deferDeepseek: true })).managedPrivateWorkspaces).toBeUndefined();
      const owners = new Map([[normalizeWorkspaceKey(privatePath, catalog.workspacePathRoot), privateEntry]]);
      const unrelated = { ...privateEntry, id: "unrelated", workspacePath: path.join(root, "project", "workspace") };
      const choices = collectNewBotWorkspaceChoices([...directoryBots, unrelated], [], catalog.workspacePathRoot, owners);
      expect(choices.fromBots.map((item) => item.path)).toEqual([sharedProject, unrelated.workspacePath]);
      expect(choices.fromBots[0]?.bots.map((bot) => bot.id)).toEqual(expect.arrayContaining([codexBot.id, deepseekBot.id]));
      expect(privateWorkspaceOwners(privatePath, owners, catalog.workspacePathRoot)?.id).toBe(privateBot.id);
      expect(privateWorkspaceOwners(path.join(privatePath, "child"), owners, catalog.workspacePathRoot)?.id).toBe(privateBot.id);
      expect(privateWorkspaceOwners(unrelated.workspacePath, owners, catalog.workspacePathRoot)).toBeUndefined();
      expect(collectNewBotWorkspaceChoices(directoryBots, [], undefined).fromBots).toEqual([]);

      const resolvedShared = path.resolve(sharedProject);
      expect(codexBot.workspacePath).toBe(resolvedShared);
      expect(deepseekBot.workspacePath).toBe(resolvedShared);
      expect(privateBot.workspacePath).not.toBe(resolvedShared);

      const codexStateDir = path.join(root, "hub", "bots", codexBot.id);
      const deepseekStateDir = path.join(root, "hub", "bots", deepseekBot.id);
      expect(codexStateDir).not.toBe(deepseekStateDir);
      expect((await loadInstanceConfig(codexStateDir)).workspacePath).toBe(resolvedShared);
      expect((await loadInstanceConfig(deepseekStateDir)).workspacePath).toBe(resolvedShared);

      // Each Bot's instructions/persona live in its own stateDir, never overwriting the shared project or each other.
      const codexInstructionsFile = botInstructionsPath(codexStateDir);
      const deepseekInstructionsFile = botInstructionsPath(deepseekStateDir);
      expect(codexInstructionsFile).not.toBe(deepseekInstructionsFile);
      expect(codexInstructionsFile.startsWith(resolvedShared)).toBe(false);
      expect(deepseekInstructionsFile.startsWith(resolvedShared)).toBe(false);

      await withBotInstructions(codexStateDir, async (file, doc) => {
        await writeBotInstructions(file, replaceBotPersona(doc, "You are Codex Reviewer."));
      });
      await withBotInstructions(deepseekStateDir, async (file, doc) => {
        await writeBotInstructions(file, replaceBotPersona(doc, "You are DeepSeek Architect."));
      });
      expect(readBotPersona(await readFile(codexInstructionsFile, "utf8"))).toBe("You are Codex Reviewer.");
      expect(readBotPersona(await readFile(deepseekInstructionsFile, "utf8"))).toBe("You are DeepSeek Architect.");

      // Run real conversations against BOTH engines on the shared project and verify each sees its own identity/persona.
      const codexSecret = (await readFile(path.join(codexStateDir, "gateway.key"), "utf8")).trim();
      const deepseekSecret = (await readFile(path.join(deepseekStateDir, "gateway.key"), "utf8")).trim();
      const observed: Record<string, { workspace?: string; instructionsPath?: string; persona: string }> = {};

      codexGateway = await attachGateway({
        stateDir: codexStateDir,
        url: `${hub.instanceUrl.replace(/^http/, "ws")}/instance`,
        secret: codexSecret,
        botId: codexBot.id,
        engine: "codex",
        runtime: createCoreServiceRuntime(),
        bridge: {
          handleAuthorizedMessage: async (input) => {
            const file = botInstructionsPath(codexStateDir);
            observed.codex = {
              workspace: input.workspaceOverride ?? (await loadInstanceConfig(codexStateDir)).workspacePath,
              instructionsPath: file,
              persona: readBotPersona(await readFile(file, "utf8")),
            };
            return { text: `codex-reply:${observed.codex.persona}` };
          },
        },
      });
      deepseekGateway = await attachGateway({
        stateDir: deepseekStateDir,
        url: `${hub.instanceUrl.replace(/^http/, "ws")}/instance`,
        secret: deepseekSecret,
        botId: deepseekBot.id,
        engine: "deepseek",
        runtime: createCoreServiceRuntime(),
        bridge: {
          handleAuthorizedMessage: async (input) => {
            const file = botInstructionsPath(deepseekStateDir);
            observed.deepseek = {
              workspace: input.workspaceOverride ?? (await loadInstanceConfig(deepseekStateDir)).workspacePath,
              instructionsPath: file,
              persona: readBotPersona(await readFile(file, "utf8")),
            };
            return { text: `deepseek-reply:${observed.deepseek.persona}` };
          },
        },
      });

      const codexChat = await hub.store.createConversation("owner", [codexBot.id], "Codex Shared Chat", "chat_codex");
      const deepseekChat = await hub.store.createConversation("owner", [deepseekBot.id], "DeepSeek Shared Chat", "chat_dsh");
      await hub.store.sendMessage("owner", { conversationId: codexChat.id, clientMsgId: "m_codex", text: "Review README", attachments: [] });
      await hub.store.sendMessage("owner", { conversationId: deepseekChat.id, clientMsgId: "m_dsh", text: "Design plan", attachments: [] });

      await waitUntil(async () => {
        const a = (await hub.store.snapshot("owner", codexChat.id)).messages;
        const b = (await hub.store.snapshot("owner", deepseekChat.id)).messages;
        return a.some((m) => m.authorType === "bot" && m.status === "complete")
          && b.some((m) => m.authorType === "bot" && m.status === "complete");
      });

      expect(observed.codex).toEqual({
        workspace: resolvedShared,
        instructionsPath: codexInstructionsFile,
        persona: "You are Codex Reviewer.",
      });
      expect(observed.deepseek).toEqual({
        workspace: resolvedShared,
        instructionsPath: deepseekInstructionsFile,
        persona: "You are DeepSeek Architect.",
      });
      // Shared project files remain completely untouched.
      expect(await readFile(path.join(sharedProject, "README.md"), "utf8")).toBe("# Shared Project\n");
    } finally {
      await codexGateway?.disconnect();
      await deepseekGateway?.disconnect();
      await manager.close();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
