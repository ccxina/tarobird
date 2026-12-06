import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { attachGateway } from "../../src/gateway/service.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { resetModelDiscoveryCacheForTest } from "../../src/runtime/cli-model-discovery.js";
import { resetOmpModelDiscoveryForTest } from "../../src/runtime/omp-model-discovery.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";
import type { SpeedTierId } from "../../src/client-protocol/speed.js";
import type { EngineObservedSpeedState } from "../../src/codex/adapter.js";

test.use({ serviceWorkers: "block" });

async function writeScript(dir: string, name: string, source: string): Promise<string> {
  const file = path.join(dir, name);
  await writeFile(file, source, "utf8");
  await chmod(file, 0o755);
  return file;
}

async function setupSpeedFixture(page: Page) {
  const root = await mkdtemp(path.join(os.tmpdir(), "e2e-speed-modes-"));
  const prevEnv = {
    TAROBOT_MODEL_DISCOVERY: process.env.TAROBOT_MODEL_DISCOVERY,
    CODEX_EXECUTABLE: process.env.CODEX_EXECUTABLE,
    CLAUDE_EXECUTABLE: process.env.CLAUDE_EXECUTABLE,
    OMP_EXECUTABLE: process.env.OMP_EXECUTABLE,
  };

  const fakeCodex = await writeScript(root, "fake-codex.mjs", `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-e2e" } }));
  } else if (msg.method === "model/list") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        data: [
          {
            id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "gpt-6.2-sol", isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
            serviceTiers: [
              { id: "priority", name: "Fast", description: "2x speed, increased usage" },
              { id: "ultrafast", name: "Ultrafast", description: "The fastest available responses." },
            ],
            defaultServiceTier: null,
          },
          {
            id: "gpt-6.2-astra", model: "gpt-6.2-astra", displayName: "gpt-6.2-astra",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
            serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }],
            defaultServiceTier: null,
          },
        ],
      },
    }));
  }
});
`);

  const fakeClaude = await writeScript(root, "fake-claude.mjs", `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    console.log(JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: msg.request_id,
        response: {
          fast_mode_state: "off",
          fast_mode_disabled_reason: "sdk_opt_in_required",
          models: [
            { value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5", supportsFastMode: true, supportedEffortLevels: ["high"] },
            { value: "opus", displayName: "Opus 5.5", resolvedModel: "claude-opus-5-5", supportsFastMode: true, supportedEffortLevels: ["high"] },
            { value: "sonnet", displayName: "Sonnet 5.5", resolvedModel: "claude-sonnet-5-5", supportedEffortLevels: ["high"] },
          ],
        },
      },
    }));
  }
});
`);

  const fakeOmp = await writeScript(root, "fake-omp.mjs", `#!/usr/bin/env node
import readline from "node:readline";
console.log(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2] }));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  const reply = (data) => console.log(JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: true, data }));
  if (cmd.type === "negotiate_protocol") reply({ protocolVersion: 2 });
  else if (cmd.type === "get_available_models") {
    reply({
      models: [
        { provider: "openai-codex", id: "gpt-6.2-sol", name: "gpt-6.2-sol", reasoning: true, thinking: { efforts: ["low", "high"] }, serviceTiers: ["priority", "ultrafast"], serviceTierCost: { flex: 0.5, priority: 2, ultrafast: 6 } },
        { provider: "deepseek", id: "deepseek-v4-pro", name: "deepseek-v4-pro", reasoning: true, thinking: { efforts: ["low", "high"] } },
      ],
    });
  } else if (cmd.type === "get_state") {
    reply({
      model: { provider: "openai-codex", id: "gpt-6.2-sol", serviceTiers: ["priority", "ultrafast"], serviceTierCost: { flex: 0.5, priority: 2, ultrafast: 6 } },
      thinkingLevel: "high",
      fastModeEnabled: false,
      fastModeActive: false,
      slowModeSupported: true,
      slowModeEnabled: false,
      slowModeScope: "session",
    });
  } else reply({});
});
`);

  process.env.TAROBOT_MODEL_DISCOVERY = "1";
  process.env.CODEX_EXECUTABLE = fakeCodex;
  process.env.CLAUDE_EXECUTABLE = fakeClaude;
  process.env.OMP_EXECUTABLE = fakeOmp;
  resetModelDiscoveryCacheForTest();
  resetOmpModelDiscoveryForTest();

  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  await hub.profile.update({ name: "速度测试主机", revision: (await hub.profile.read()).revision });

  // Per-conversation OMP session speed map to verify conversation isolation end-to-end!
  const ompConvTier = new Map<string, SpeedTierId>();
  const gateways = [];

  const specs = [
    { id: "codexbot", engine: "codex" as const, model: "gpt-6.2-sol", effort: "high" },
    { id: "claudebot", engine: "claude" as const, model: "opus", effort: "high" },
    { id: "ompbot", engine: "omp" as const, model: "openai-codex/gpt-6.2-sol", effort: "high" },
    { id: "kimibot", engine: "kimi" as const, model: "kimi-for-coding", effort: "high" },
  ];

  for (const spec of specs) {
    const stateDir = path.join(root, spec.id);
    const workspacePath = path.join(stateDir, "workspace");
    await mkdir(workspacePath, { recursive: true });
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({
      engine: spec.engine,
      model: spec.model,
      effort: spec.effort,
      workspacePath,
      locale: "zh",
    }));
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,engine,model,effort,secret_hash) VALUES(?,?,?,?,?,?)", [
      spec.id, spec.id, spec.engine, spec.model, spec.effort, hashSecret(secret),
    ]);
    const ompBridge = spec.engine === "omp"
      ? {
          handleAuthorizedMessage: async () => ({ text: "unused" }),
          getSpeedState: async ({ conversationKey }: { chatId: number; conversationKey: string }): Promise<EngineObservedSpeedState | null> => {
            const tier = ompConvTier.get(conversationKey);
            if (!tier) return null;
            return {
              live: true,
              model: "openai-codex/gpt-6.2-sol",
              configured: tier,
              effective: tier === "default" ? "default" : tier,
              effectiveStatus: tier === "default" ? "off" : "active",
              serviceTiers: ["priority", "ultrafast"],
              serviceTierCost: { flex: 0.5, priority: 2, ultrafast: 6 },
              slowModeSupported: true,
              slowModeEnabled: tier === "flex",
              fastModeEnabled: tier === "priority" || tier === "ultrafast",
              fastModeActive: tier === "priority" || tier === "ultrafast",
            };
          },
          setSpeedState: async ({ conversationKey, tier }: { chatId: number; conversationKey: string; tier: SpeedTierId }) => {
            const normalized: SpeedTierId = tier === "fast" ? "priority" : tier;
            if (normalized === "") ompConvTier.delete(conversationKey);
            else ompConvTier.set(conversationKey, normalized);
            return {
              ok: true as const,
              state: {
                live: true,
                model: "openai-codex/gpt-6.2-sol",
                configured: normalized,
                effective: normalized === "" || normalized === "default" ? "default" : normalized,
                effectiveStatus: normalized === "" || normalized === "default" ? "off" as const : "active" as const,
                serviceTiers: ["priority", "ultrafast"],
                serviceTierCost: { flex: 0.5, priority: 2, ultrafast: 6 },
                slowModeSupported: true,
                slowModeEnabled: normalized === "flex",
                fastModeEnabled: normalized === "priority" || normalized === "ultrafast",
                fastModeActive: normalized === "priority" || normalized === "ultrafast",
              },
            };
          },
        }
      : { handleAuthorizedMessage: async () => ({ text: "unused" }) };

    gateways.push(await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      secret,
      botId: spec.id,
      engine: spec.engine,
      model: spec.model,
      effort: spec.effort,
      runtime: createCoreServiceRuntime(),
      bridge: ompBridge,
    }));
  }

  const codexChat = await hub.store.createConversation("owner", ["codexbot"], "Codex 速度测试", "codex-chat");
  const claudeChat = await hub.store.createConversation("owner", ["claudebot"], "Claude 速度测试", "claude-chat");
  const ompChatA = await hub.store.createConversation("owner", ["ompbot"], "OMP 对话 A", "omp-a");
  const ompChatB = await hub.store.createConversation("owner", ["ompbot"], "OMP 对话 B", "omp-b");
  const kimiChat = await hub.store.createConversation("owner", ["kimibot"], "Kimi 无速度档位", "kimi-chat");

  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await waitForClientOnline(page);

  return {
    root,
    hub,
    codexChat,
    claudeChat,
    ompChatA,
    ompChatB,
    kimiChat,
    config: async (id: string) => JSON.parse(await readFile(path.join(root, id, "config.json"), "utf8")),
    dispose: async () => {
      await page.close();
      for (const gw of gateways) await gw.disconnect();
      await hub.close();
      resetModelDiscoveryCacheForTest();
      resetOmpModelDiscoveryForTest();
      for (const [key, value] of Object.entries(prevEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}

const desktopControls = (page: Page) => page.locator(".host-workspace:not([hidden]) .composer-model-controls");

test("desktop chat speed control enforces cost disclosure, preserves model/effort, isolates OMP conversations, and handles fallbacks & older workers", async ({ page }) => {
  const f = await setupSpeedFixture(page);
  try {
    // 1. Codex: default untouched, native tiers (Fast + Ultrafast), cost confirmation + Cancel -> 0 writes, Confirm -> Ultrafast active!
    await selectConversation(page, f.codexChat.title);
    const speedBtn = desktopControls(page).getByRole("button", { name: /^速度模式：/ });
    const modelBtn = desktopControls(page).getByRole("button", { name: /^模型设置：/ });
    const effortBtn = desktopControls(page).getByRole("button", { name: /^思考强度：/ });
    await expect(speedBtn).toBeVisible();
    await expect(speedBtn).toHaveAccessibleName("速度模式：标准");
    await expect(modelBtn).toHaveText("gpt-6.2-sol");
    await expect(effortBtn).toHaveText("high");

    // Verify toolbar fits cleanly at narrow desktop width 780px!
    await page.setViewportSize({ width: 780, height: 900 });
    const toolbarFits = await page.locator(".host-workspace:not([hidden]) .composer-toolbar").evaluate(node => node.scrollWidth <= node.clientWidth);
    expect(toolbarFits).toBe(true);
    await page.setViewportSize({ width: 1360, height: 900 });

    await speedBtn.click();
    const speedMenu = page.getByRole("group", { name: "快捷选择速度模式", exact: true });
    await expect(speedMenu).toContainText("已从本机 CLI 能力目录读取");
    await expect(speedMenu).toContainText("当前生效：标准（默认）");

    // Click Ultrafast -> MUST show extra-cost confirmation BEFORE any write!
    await speedMenu.locator('[data-tier="ultrafast"]').click();
    const confirmBox = speedMenu.getByRole("region", { name: "确认额外消耗", exact: true });
    await expect(confirmBox).toBeVisible();
    await expect(confirmBox).toContainText("Ultrafast");

    // Cancel must send zero writes and leave config untouched!
    await confirmBox.getByRole("button", { name: "取消", exact: true }).click();
    await expect(confirmBox).toHaveCount(0);
    expect((await f.config("codexbot")).codexServiceTier).toBeUndefined();

    // Confirm Ultrafast -> saves codexServiceTier="ultrafast" while keeping model & effort unchanged!
    await speedMenu.locator('[data-tier="ultrafast"]').click();
    await speedMenu.getByRole("button", { name: "确认启用 Ultrafast", exact: true }).click();
    await expect(speedMenu).toContainText("当前生效：Ultrafast");
    await expect(speedBtn).toHaveAccessibleName("速度模式：Ultrafast");
    expect(await f.config("codexbot")).toMatchObject({
      model: "gpt-6.2-sol",
      effort: "high",
      codexServiceTier: "ultrafast",
    });

    // Close menu, switch model from gpt-6.2-sol -> gpt-6.2-astra -> speed control IMMEDIATELY reflects fallback!
    await page.keyboard.press("Escape");
    await modelBtn.click();
    const modelMenu = page.getByRole("group", { name: "快捷选择模型", exact: true });
    await modelMenu.getByRole("button", { name: /^gpt-6\.2-astra/ }).click();
    await expect(modelBtn).toHaveText("gpt-6.2-astra");
    await expect(speedBtn).toHaveAccessibleName("速度模式：已回退");

    await speedBtn.click();
    await expect(speedMenu).toContainText("当前生效：标准（已选 Ultrafast 未激活）");
    await expect(speedMenu.locator('[data-tier="ultrafast"]')).toBeDisabled();
    await expect(speedMenu.locator('[data-tier="priority"]')).toBeEnabled();

    // Turning OFF to Standard saves immediately without asking for extra-cost confirmation!
    await speedMenu.locator('[data-tier="default"]').click();
    await expect(speedMenu.getByRole("region", { name: "确认额外消耗", exact: true })).toHaveCount(0);
    await expect(speedBtn).toHaveAccessibleName("速度模式：标准");
    expect(await f.config("codexbot")).toMatchObject({
      model: "gpt-6.2-astra",
      effort: "high",
      codexServiceTier: "default",
    });
    await page.keyboard.press("Escape");

    // 2. Claude: ONLY Standard + Fast (NO Ultrafast), shows sdk_opt_in_required, cost confirmation -> claudeFastMode=true, model switch to sonnet -> fallback!
    await selectConversation(page, f.claudeChat.title);
    await expect(speedBtn).toHaveAccessibleName("速度模式：标准");
    await speedBtn.click();
    await expect(speedMenu.locator('[data-tier="default"]')).toBeVisible();
    await expect(speedMenu.locator('[data-tier="fast"]')).toBeVisible();
    await expect(speedMenu.locator('[data-tier="ultrafast"]')).toHaveCount(0);
    await expect(speedMenu).toContainText("非交互式 Claude 会话默认关闭 Fast 模式");

    await speedMenu.locator('[data-tier="fast"]').click();
    await expect(speedMenu.getByRole("region", { name: "确认额外消耗", exact: true })).toContainText("prompt cache");
    await speedMenu.getByRole("button", { name: "确认启用 Fast", exact: true }).click();
    // No running Claude process has confirmed Fast yet: the entry and the panel both say pending, not in effect.
    await expect(speedBtn).toHaveAccessibleName("速度模式：Fast 待确认");
    await expect(speedBtn).toHaveClass(/is-pending/);
    await expect(speedMenu).toContainText("已配置：Fast（待引擎确认）");
    expect(await f.config("claudebot")).toMatchObject({
      model: "opus",
      effort: "high",
      claudeFastMode: true,
    });
    await page.keyboard.press("Escape");

    // Switch Claude model to sonnet -> speed immediately shows fallback & disables Fast!
    await modelBtn.click();
    await page.getByRole("group", { name: "快捷选择模型", exact: true }).getByRole("button", { name: /Sonnet 5\.5/ }).click();
    await expect(speedBtn).toHaveAccessibleName("速度模式：已回退");
    await speedBtn.click();
    await expect(speedMenu.locator('[data-tier="fast"]')).toBeDisabled();
    await page.keyboard.press("Escape");

    // 3. OMP: conversation-scoped isolation between ompChatA and ompChatB + multipliers (2x / 6x / 0.5x)!
    await selectConversation(page, f.ompChatA.title);
    await expect(speedBtn).toHaveAccessibleName("速度模式：标准");
    await speedBtn.click();
    await expect(speedMenu).toContainText("作用域：当前对话（OMP 会话）");
    await expect(speedMenu.locator('[data-tier="priority"]')).toContainText("2x");
    await expect(speedMenu.locator('[data-tier="ultrafast"]')).toContainText("6x");
    await expect(speedMenu.locator('[data-tier="flex"]')).toContainText("0.5x");

    await speedMenu.locator('[data-tier="priority"]').click();
    await expect(speedMenu.getByRole("region", { name: "确认额外消耗", exact: true })).toContainText("2x");
    await speedMenu.getByRole("button", { name: "确认启用 Fast", exact: true }).click();
    await expect(speedBtn).toHaveAccessibleName("速度模式：Fast");
    // Bot-wide config.json MUST NOT be touched by conversation-scoped OMP speed!
    expect((await f.config("ompbot")).ompServiceTier).toBeUndefined();
    await page.keyboard.press("Escape");

    // Switch to ompChatB -> MUST STILL BE Standard! And Slow (Flex) activates without cost confirmation!
    await selectConversation(page, f.ompChatB.title);
    await expect(speedBtn).toHaveAccessibleName("速度模式：标准");
    await speedBtn.click();
    await speedMenu.locator('[data-tier="flex"]').click();
    await expect(speedMenu.getByRole("region", { name: "确认额外消耗", exact: true })).toHaveCount(0);
    await expect(speedBtn).toHaveAccessibleName("速度模式：Slow (Flex)");
    await page.keyboard.press("Escape");

    // Switching back to ompChatA still shows Fast!
    await selectConversation(page, f.ompChatA.title);
    await expect(speedBtn).toHaveAccessibleName("速度模式：Fast");

    // 4. Kimi (unsupported engine): speed trigger is absent!
    await selectConversation(page, f.kimiChat.title);
    await expect(desktopControls(page).getByRole("button", { name: /^速度模式：/ })).toHaveCount(0);

    // 5. Older Bot worker (speedSettings = false -> 404 speed_unsupported): degrades cleanly without errors!
    const workerEntry = (f.hub as unknown as { bots: Map<string, { speedSettings: boolean }> }).bots.get("codexbot");
    workerEntry!.speedSettings = false;
    await selectConversation(page, f.codexChat.title);
    await expect(desktopControls(page).getByRole("button", { name: /^速度模式：/ })).toHaveCount(0);
  } finally {
    await f.dispose();
  }
});

test("mobile chat provides 1-tap header speed control and Chat Actions entry without overflowing narrow viewports", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await setupSpeedFixture(page);
  try {
    // 1. Codex on 390x844 phone viewport: 1-tap header speed button beside "..."
    await selectConversation(page, f.codexChat.title);
    const mobileSpeedBtn = page.locator(".host-workspace:not([hidden]) .phone-speed-trigger");
    await expect(mobileSpeedBtn).toBeVisible();
    await expect(mobileSpeedBtn).toHaveAccessibleName("速度模式：标准");

    // Composer height stays compact (<= 116px) and zero horizontal overflow!
    const composerBox = await page.locator(".host-workspace:not([hidden]) .composer-wrap").boundingBox();
    expect(composerBox!.height).toBeLessThanOrEqual(116);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    // Tap 1-tap header trigger -> opens mobile Speed dialog
    await mobileSpeedBtn.click();
    const dialog = page.getByRole("dialog", { name: "速度模式", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('[data-tier="priority"]')).toBeVisible();
    await expect(dialog.locator('[data-tier="ultrafast"]')).toBeVisible();

    // Cost confirmation works on mobile too!
    await dialog.locator('[data-tier="priority"]').click();
    await expect(dialog.getByRole("region", { name: "确认额外消耗", exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "确认启用 Fast", exact: true }).click();
    await expect(dialog).toContainText("当前生效：Fast");

    await dialog.getByRole("button", { name: "关闭速度模式", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(mobileSpeedBtn).toHaveAccessibleName("速度模式：Fast");
    await expect(mobileSpeedBtn).toContainText("Fast");

    // Narrowest phone width 320x568 with active Fast badge in header: STILL zero horizontal overflow!
    await page.setViewportSize({ width: 320, height: 568 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });

    // 2. Also reachable via mobile "..." Chat Actions sheet -> "速度模式" row!
    await page.locator(".host-workspace:not([hidden]) .conversation-header").getByRole("button", { name: "更多聊天操作", exact: true }).click();
    const actionsSheet = page.getByRole("dialog", { name: "聊天操作", exact: true });
    await expect(actionsSheet).toBeVisible();
    await actionsSheet.getByRole("button", { name: "速度模式", exact: true }).click();
    await expect(dialog).toBeVisible();

    // Turn off back to Standard!
    await dialog.locator('[data-tier="default"]').click();
    await expect(dialog).toContainText("当前生效：标准（默认）");
    await dialog.getByRole("button", { name: "关闭速度模式", exact: true }).click();
    await expect(mobileSpeedBtn).toHaveAccessibleName("速度模式：标准");

    // 2b. Claude Fast saved with no running process: header entry and dialog say pending, never "in effect".
    await page.getByRole("button", { name: "打开会话列表", exact: true }).click();
    await selectConversation(page, f.claudeChat.title);
    await expect(mobileSpeedBtn).toHaveAccessibleName("速度模式：标准");
    await mobileSpeedBtn.click();
    await dialog.locator('[data-tier="fast"]').click();
    await dialog.getByRole("button", { name: "确认启用 Fast", exact: true }).click();
    await expect(dialog).toContainText("已配置：Fast（待引擎确认）");
    await expect(dialog).not.toContainText("当前生效：Fast");
    await dialog.getByRole("button", { name: "关闭速度模式", exact: true }).click();
    await expect(mobileSpeedBtn).toHaveAccessibleName("速度模式：Fast 待确认");
    await expect(mobileSpeedBtn).toContainText("Fast 待确认");
    await expect(mobileSpeedBtn).toHaveClass(/is-pending/);
    await page.setViewportSize({ width: 320, height: 568 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });

    // 3. Unsupported engine (Kimi) on mobile: NO header speed trigger and NO "速度模式" action row!
    await page.getByRole("button", { name: "打开会话列表", exact: true }).click();
    await selectConversation(page, f.kimiChat.title);
    await expect(page.locator(".host-workspace:not([hidden]) .phone-speed-trigger")).toHaveCount(0);
    await page.locator(".host-workspace:not([hidden]) .conversation-header").getByRole("button", { name: "更多聊天操作", exact: true }).click();
    await expect(actionsSheet.getByRole("button", { name: "速度模式", exact: true })).toHaveCount(0);
  } finally {
    await f.dispose();
  }
});

test("inherited Codex Fast can be turned off via chat speed menu and /fast off, and Claude /config card blocks unconfirmed Fast writes", async ({ page }) => {
  const prevCodexHome = process.env.CODEX_HOME;
  const f = await setupSpeedFixture(page);
  const codexHome = path.join(f.root, "isolated-codex-home");
  await mkdir(codexHome, { recursive: true });
  const tomlPath = path.join(codexHome, "config.toml");
  const originalToml = 'model = "gpt-6.2-sol"\nservice_tier = "fast"\n';
  await writeFile(tomlPath, originalToml, "utf8");
  process.env.CODEX_HOME = codexHome;

  try {
    // 1. Inherited Codex Fast from CODEX_HOME/config.toml -> trigger shows Fast, clicking Standard persists "default"!
    await selectConversation(page, f.codexChat.title);
    const speedBtn = desktopControls(page).getByRole("button", { name: /^速度模式：/ });
    await expect(speedBtn).toHaveAccessibleName("速度模式：Fast");
    await speedBtn.click();
    const speedMenu = page.getByRole("group", { name: "快捷选择速度模式", exact: true });
    await expect(speedMenu).toContainText("当前生效：Fast");
    await expect(speedMenu.locator('[data-tier="priority"]')).toHaveAttribute("aria-pressed", "true");
    await expect(speedMenu.locator('[data-tier="default"]')).toHaveAttribute("aria-pressed", "false");

    await speedMenu.locator('[data-tier="default"]').click();
    await expect(speedMenu).toContainText("当前生效：标准（默认）");
    await expect(speedBtn).toHaveAccessibleName("速度模式：标准");
    expect((await f.config("codexbot")).codexServiceTier).toBe("default");
    expect(await readFile(tomlPath, "utf8")).toBe(originalToml);
    await page.keyboard.press("Escape");

    // 2. Remove Bot override so inherited Fast returns, then verify /fast off in chat writes "default" and keeps config.toml intact!
    const rawCodexCfg = await f.config("codexbot");
    delete rawCodexCfg.codexServiceTier;
    await writeFile(path.join(f.root, "codexbot", "config.json"), JSON.stringify(rawCodexCfg));
    await selectConversation(page, f.claudeChat.title);
    await selectConversation(page, f.codexChat.title);
    await expect(speedBtn).toHaveAccessibleName("速度模式：Fast");

    await page.getByLabel("消息", { exact: true }).fill("/fast off");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(page.locator(".message-blocks").filter({ hasText: "Codex Fast Mode 已关闭" })).toHaveCount(1);
    expect((await f.config("codexbot")).codexServiceTier).toBe("default");
    expect(await readFile(tomlPath, "utf8")).toBe(originalToml);

    // Re-read via UI after /fast off -> MUST show Standard!
    await speedBtn.click();
    await expect(speedMenu).toContainText("当前生效：标准（默认）");
    await page.keyboard.press("Escape");

    // 2b. Inherited Codex Ultrafast preserved when saving ONLY locale in /config form (no downgrade to fast)!
    const ultratoml = 'model = "gpt-6.2-sol"\nservice_tier = "ultrafast"\n';
    await writeFile(tomlPath, ultratoml, "utf8");
    const resetCodexCfg = await f.config("codexbot");
    delete resetCodexCfg.codexServiceTier;
    await writeFile(path.join(f.root, "codexbot", "config.json"), JSON.stringify(resetCodexCfg));
    await selectConversation(page, f.claudeChat.title);
    await selectConversation(page, f.codexChat.title);
    await expect(speedBtn).toHaveAccessibleName("速度模式：Ultrafast");

    await page.getByLabel("消息", { exact: true }).fill("/config");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    const codexCard = page.locator(".rich-card").last();
    await expect(codexCard).toBeVisible();
    await expect(codexCard.locator('select[name="fast"]')).toHaveValue("keep");
    await codexCard.locator('select[name="locale"]').selectOption("en");
    await codexCard.getByRole("button", { name: "保存设置", exact: true }).click();
    await expect.poll(async () => (await f.config("codexbot")).locale).toBe("en");
    expect((await f.config("codexbot")).codexServiceTier).toBeUndefined();
    expect(await readFile(tomlPath, "utf8")).toBe(ultratoml);
    await speedBtn.click();
    await expect(speedMenu).toContainText("当前生效：Ultrafast");
    await page.keyboard.press("Escape");

    // Restore original fast toml for cleanup consistency
    await writeFile(tomlPath, originalToml, "utf8");

    // 3. Claude /config card: clicking "Fast 开" MUST NOT write claudeFastMode=true without confirmation!
    await selectConversation(page, f.claudeChat.title);
    await page.getByLabel("消息", { exact: true }).fill("/config");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    const fastOnBtn = page.getByRole("button", { name: "Fast 开", exact: true }).first();
    await expect(fastOnBtn).toBeVisible();
    await fastOnBtn.click();
    await expect(page.locator(".message-blocks").filter({ hasText: "本次尚未修改设置" })).toHaveCount(1);
    expect((await f.config("claudebot")).claudeFastMode).toBeUndefined();

    // 4. Historical pre-upgrade Claude /config card (exact 4ed5c0da shape: no fast_keep_v1 marker, prefilled fast="off"):
    // enable Claude Fast via /fast on confirm, reload App, reopen that historical card, change ONLY locale -> claudeFastMode stays true!
    const history = await f.hub.store.listMessages("owner", f.claudeChat.id);
    const currentConfigCard = [...history.messages]
      .reverse()
      .flatMap((message) => message.blocks)
      .find((block): block is Extract<typeof block, { type: "card" }> => block.type === "card" && block.elements.some((el) => el.type === "form"));
    expect(currentConfigCard).toBeDefined();
    const legacyCardPayload = JSON.parse(JSON.stringify(currentConfigCard));
    const legacyForm = legacyCardPayload.elements.find((el: { type: string }) => el.type === "form");
    const legacyFastSelect = legacyForm.children.find((el: { name?: string }) => el.name === "fast");
    legacyFastSelect.options = [{ label: "Fast 开", value: "on" }, { label: "Fast 关", value: "off" }];
    legacyFastSelect.extra = { ...(legacyFastSelect.extra ?? {}), initial_option: "off" };
    const legacySubmit = legacyForm.children.find((el: { extra?: { form_action_type?: string } }) => el.extra?.form_action_type === "submit");
    legacySubmit.text = "保存历史旧卡";
    if (legacySubmit.value && typeof legacySubmit.value === "object") delete legacySubmit.value.value;
    if (Array.isArray(legacySubmit.extra?.behaviors)) {
      for (const behavior of legacySubmit.extra.behaviors) {
        if (behavior?.value && typeof behavior.value === "object") delete behavior.value.value;
      }
    }
    await f.hub.store.publishBotMessage("claudebot", {
      conversationId: f.claudeChat.id,
      status: "complete",
      blocks: [legacyCardPayload],
    });
    await page.getByLabel("消息", { exact: true }).fill("/fast on confirm");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await f.config("claudebot")).claudeFastMode).toBe(true);

    await page.reload();
    await waitForClientOnline(page);
    await selectConversation(page, f.claudeChat.title);
    const legacySubmitBtn = page.getByRole("button", { name: "保存历史旧卡", exact: true });
    await expect(legacySubmitBtn).toBeVisible();
    const legacyCard = page.locator(".rich-card").filter({ has: legacySubmitBtn });
    await expect(legacyCard.locator('select[name="fast"]')).toHaveValue("off");
    await legacyCard.locator('select[name="locale"]').selectOption("en");
    await legacySubmitBtn.click();
    await expect.poll(async () => (await f.config("claudebot")).locale).toBe("en");
    expect((await f.config("claudebot")).claudeFastMode).toBe(true);
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    await f.dispose();
  }
});
