import { test, expect, type Page } from "@playwright/test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { CUSTOM_ACP_AGENTS_CAPABILITY } from "../../src/client-protocol/custom-agents.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { mobileHome, openMobileHome, openWorkspacePage, waitForClientOnline } from "./fixtures/mobile.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";

test.use({ serviceWorkers: "block" });

const MOCK_ACP_BRIDGE = `#!/usr/bin/env node
const readline = require("node:readline");
const sessions = new Map();
let seq = 1;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch { return; }
  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "genericagent-e2e", title: "GenericAgent ACP", version: "0.2.1" },
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
        },
      },
    });
    return;
  }
  if (method === "session/new") {
    const sid = "ga_e2e_" + (seq++);
    sessions.set(sid, []);
    send({ jsonrpc: "2.0", id, result: { sessionId: sid } });
    return;
  }
  if (method === "session/prompt") {
    const sid = params.sessionId;
    const history = sessions.get(sid) || [];
    const text = Array.isArray(params.prompt)
      ? params.prompt.map((b) => (b && typeof b.text === "string" ? b.text : "")).join("\\n")
      : "";
    history.push(text);
    sessions.set(sid, history);
    const first = history[0] || "";
    const match = first.match(/TOKEN:([A-Z0-9-]+)/);
    const token = match ? match[1] : "NONE";
    const reply = "GenericAgent E2E turn " + history.length + " remembers " + token;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } },
      },
    });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
});
`;

async function pairOwner(page: Page, hub: HubServer) {
  await preparePairing(page, hub, [{ name: "Direct", url: hub.url }]);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await waitForClientOnline(page);
}

async function openNewBot(page: Page) {
  await openMobileHome(page);
  const scope = (page.viewportSize()?.width ?? 1360) <= 760 ? mobileHome(page) : page;
  await scope.getByRole("button", { name: "新建", exact: true }).filter({ visible: true }).click();
  await page.getByRole("button", { name: "新建 Bot", exact: true })
    .or(page.getByRole("menuitem", { name: "新建 Bot", exact: true })).click();
}

async function startFixture(page: Page) {
  const root = await mkdtemp(path.join(os.tmpdir(), "custom-acp-e2e-"));
  const bridgePath = path.join(root, "mock-genericagent-acp.cjs");
  await writeFile(bridgePath, MOCK_ACP_BRIDGE, "utf8");
  await chmod(bridgePath, 0o755);

  const hub = await HubServer.start({
    stateDir: root,
    clientDir: path.resolve("dist"),
    managedBots: {
      entrypoint: path.resolve("../dist/src/index.js"),
      env: {
        ...process.env,
        HOME: root,
        TAROBOT_HOST_DIR: root,
        TAROBOT_MODEL_DISCOVERY: "0",
      },
    },
  });

  try {
    await hub.profile.update({ name: "ACP Host", revision: (await hub.profile.read()).revision });
    await page.goto(hub.url);
    await pairOwner(page, hub);
    return {
      root,
      bridgePath,
      hub,
      dispose: async () => {
        await page.close().catch(() => undefined);
        await hub.close().catch(() => undefined);
        await rm(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await page.close().catch(() => undefined);
    await hub.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

for (const viewport of [
  { label: "desktop", width: 1360, height: 900 },
  { label: "phone", width: 390, height: 844 },
]) {
  test(`adds and selects a CLI from New Bot on the chosen host (${viewport.label})`, async ({ page }) => {
    const f = await startFixture(page);
    try {
      const otherRoot = path.join(f.root, "other-host");
      const other = await HubServer.start({
        stateDir: otherRoot,
        origins: [f.hub.url],
        managedBots: {
          entrypoint: path.resolve("../dist/src/index.js"),
          env: { ...process.env, HOME: otherRoot, TAROBOT_HOST_DIR: otherRoot, TAROBOT_MODEL_DISCOVERY: "0" },
        },
      });
      try {
        await other.profile.update({ name: "Other ACP Host", revision: (await other.profile.read()).revision });
        await page.routeWebSocket(other.url.replace(/^http/, "ws") + "/ws", socket => {
          const upstream = socket.connectToServer();
          upstream.onMessage(message => {
            if (typeof message !== "string") return socket.send(message);
            const frame = JSON.parse(message);
            if (frame.type === "ready") {
              frame.serverCapabilities = frame.serverCapabilities.filter((cap: string) => cap !== CUSTOM_ACP_AGENTS_CAPABILITY);
            }
            socket.send(JSON.stringify(frame));
          });
        });
        await clickAppAction(page, "连接另一台主机");
        await pairOwner(page, other);
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await openNewBot(page);
        const chooser = page.getByRole("dialog", { name: "选择运行主机", exact: true });
        await chooser.getByRole("button", { name: /^ACP Host/ }).click();
        const draft = page.getByRole("dialog", { name: "新建 Bot", exact: true });
        await expect(draft).toContainText("运行于 ACP Host");
        const engine = draft.getByRole("combobox", { name: "引擎", exact: true });
        await expect(engine).toBeEnabled();
        const originalEngine = await engine.inputValue();
        const name = draft.getByLabel("Bot 名称", { exact: true });
        await name.fill("Draft ACP Bot");
        await draft.getByText("高级设置", { exact: true }).click();
        const workspace = draft.getByLabel("工作区（可选）");
        await workspace.fill(f.root);

        const title = "添加其他 CLI（ACP）…";
        const add = draft.getByRole("button", { name: title, exact: true });
        const registration = page.getByRole("dialog", { name: title, exact: true });
        const executable = registration.getByLabel("主机可执行文件路径");
        const args = registration.getByLabel("启动参数（可选，按空格分隔）");
        const agentName = registration.getByLabel("显示名称");
        const testConnection = registration.getByRole("button", { name: "测试连接", exact: true });
        const save = registration.getByRole("button", { name: "验证并保存", exact: true });
        // Read the registry file and Bot table directly to detect unintended writes.
        const expectNoWrites = async () => {
          await expect(readFile(path.join(f.root, "custom-agents.json"))).rejects.toMatchObject({ code: "ENOENT" });
          expect(other.customAgents.list().agents).toEqual([]);
          expect(await f.hub.store.db.all("SELECT id FROM bots")).toEqual([]);
          expect(await other.store.db.all("SELECT id FROM bots")).toEqual([]);
        };

        await expect(add).toBeVisible();
        await add.click();
        await expect(registration).toContainText("运行于 ACP Host");
        await expect(registration).toContainText(/ACP.*stdio/);
        await agentName.fill("Canceled Agent");
        await executable.fill(process.execPath);
        await args.fill(f.bridgePath);
        await testConnection.click();
        await expect(registration.getByRole("status")).toContainText("ACP 握手成功");
        await registration.getByRole("button", { name: "取消", exact: true }).click();
        await expect(registration).toBeHidden();
        await expect(add).toBeFocused();
        await expect(name).toHaveValue("Draft ACP Bot");
        await expect(workspace).toHaveValue(f.root);
        await expect(engine).toHaveValue(originalEngine);
        await expectNoWrites();

        await add.click();
        await agentName.fill("Draft Bridge");
        await executable.fill(path.join(f.root, "missing-cli"));
        await testConnection.click();
        await expect(registration.getByRole("alert")).toContainText("未找到该可执行文件");
        await expectNoWrites();
        await executable.fill(process.execPath);
        await args.fill('-e "process.exit(1)"');
        await save.click();
        await expect(registration.getByRole("alert")).toContainText("在完成 ACP 握手前已退出");
        await expect(agentName).toHaveValue("Draft Bridge");
        await expect(args).toHaveValue('-e "process.exit(1)"');
        await expectNoWrites();

        await args.fill(f.bridgePath);
        await testConnection.click();
        await expect(registration.getByRole("status")).toContainText("ACP 握手成功");
        await save.click();
        await expect(registration).toBeHidden();
        await expect(engine).toHaveValue("custom-acp:draft-bridge");
        await expect(draft.getByRole("button", { name: "创建 Bot", exact: true })).toBeEnabled();
        await expect(name).toHaveValue("Draft ACP Bot");
        await expect(workspace).toHaveValue(f.root);
        expect(f.hub.customAgents.list().agents.map(agent => agent.id)).toEqual(["draft-bridge"]);
        expect(other.customAgents.list().agents).toEqual([]);
        expect(await f.hub.store.db.all("SELECT id FROM bots")).toEqual([]);
        await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);

        const registryPath = path.join(f.root, "custom-agents.json");
        const registered = await readFile(registryPath);
        await add.click();
        await agentName.fill("Duplicate CLI");
        await executable.fill(process.execPath);
        await args.fill('-e "process.exit(1)"');
        const agentId = registration.getByLabel("标识 ID（英文小写/数字/连字符）");
        await agentId.fill("draft-bridge");
        await expect(agentId).toHaveAttribute("aria-invalid", "true");
        await expect(registration.getByRole("alert")).toContainText("此标识 ID 已登记");
        await expect(save).toBeDisabled();
        expect(await readFile(registryPath)).toEqual(registered);
        await agentId.fill("second-cli");
        await expect(save).toBeEnabled();

        // An older Host still lists the registered CLI but has no create-only route.
        const settingsUrl = `${f.hub.url}/api/settings/custom-agents`;
        await page.route(settingsUrl, async route => {
          if (route.request().method() === "POST") await route.fulfill({ status: 404, json: { error: "not_found" } });
          else await route.continue();
        });
        await save.click();
        await expect(registration.getByRole("alert")).toContainText("请更新主机后再从这里添加 CLI");
        await page.unroute(settingsUrl);
        expect(await readFile(registryPath)).toEqual(registered);
        await registration.getByRole("button", { name: "取消", exact: true }).click();
        await expect(engine).toHaveValue("custom-acp:draft-bridge");

        await draft.getByRole("button", { name: "创建 Bot", exact: true }).click();
        await expect(draft.getByText("Draft ACP Bot 已创建", { exact: true })).toBeVisible();
        expect(await f.hub.store.db.all("SELECT name, engine FROM bots")).toEqual([{ name: "Draft ACP Bot", engine: "custom-acp" }]);
        expect(await other.store.db.all("SELECT id FROM bots")).toEqual([]);

        await page.keyboard.press("Escape");
        await openNewBot(page);
        await chooser.getByRole("button", { name: /^Other ACP Host/ }).click();
        await expect(draft).toContainText("运行于 Other ACP Host");
        await expect(engine).toBeEnabled();
        await expect(engine.locator('option[value="custom-acp:draft-bridge"]')).toHaveCount(0);
        await expect(add).toHaveCount(0);
      } finally {
        await page.close();
        await other.close();
      }
    } finally {
      await f.dispose();
    }
  });

  test(`registers host-local custom ACP agent, creates Bot, and exchanges multi-turn chat (${viewport.label})`, async ({ page }, info) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const f = await startFixture(page);
    try {
      // 1. Open Settings -> Engine programs -> Custom ACP Agents
      await openWorkspacePage(page, "设置");
      await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: /^引擎程序/ }).click();
      const customSection = page.locator(".custom-agents-settings:visible");
      await expect(customSection).toBeVisible();

      await customSection.getByRole("button", { name: "添加自定义 ACP Agent", exact: true }).click();

      // 2. Test failure with missing executable leaves zero saved state
      await customSection.getByLabel("显示名称").fill("GenericAgent");
      await customSection.getByLabel("主机可执行文件路径").fill(path.join(f.root, "missing-bin"));
      await customSection.getByRole("button", { name: "测试连接", exact: true }).click();
      await expect(customSection.locator(".custom-agent-probe-fail")).toContainText("未找到该可执行文件");
      expect(f.hub.customAgents.list().agents).toEqual([]);

      // 3. Test valid local ACP stdio bridge & verify capability badges
      await customSection.getByLabel("主机可执行文件路径").fill(process.execPath);
      await customSection.getByLabel("启动参数（可选，按空格分隔）").fill(f.bridgePath);
      await customSection.getByRole("button", { name: "测试连接", exact: true }).click();
      const okBox = customSection.locator(".custom-agent-probe-ok");
      await expect(okBox).toContainText("ACP 握手成功");
      await expect(okBox).toContainText("ACP v1");
      await expect(okBox).toContainText("不支持会话恢复");
      await expect(okBox).toContainText("按 Agent 自身权限");

      // 4. Verify & save -> persists across reload
      await customSection.getByRole("button", { name: "验证并保存", exact: true }).click();
      await expect(customSection.getByRole("status")).toContainText("已验证并保存到此主机");
      const savedCard = customSection.locator('[data-custom-agent-id="genericagent"]');
      await expect(savedCard).toContainText("GenericAgent");
      await expect(savedCard).toContainText("可执行文件可用");
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: info.outputPath(`custom-acp-settings-${viewport.label}.png`) });

      // Close settings and open New Bot
      if (viewport.width <= 760) {
        await page.locator(".preferences-dialog .preferences-header button").first().click();
        await page.locator(".preferences-dialog .preferences-header button").first().click();
        await page.locator(".mobile-home").getByRole("navigation", { name: "主导航" }).getByRole("button", { name: /^消息/ }).click();
      } else {
        await page.locator(".preferences-dialog .preferences-header button").first().click();
      }
      await openNewBot(page);

      await page.getByLabel("Bot 名称", { exact: true }).fill("GA Worker");
      await page.getByLabel("引擎", { exact: true }).selectOption("custom-acp:genericagent");
      await expect(page.locator(".bot-setup .custom-agent-caps")).toContainText("不支持会话恢复");
      await page.getByRole("button", { name: "创建 Bot", exact: true }).click();

      await expect(page.getByText("GA Worker 已创建", { exact: true })).toBeVisible({ timeout: 20_000 });
      await expect(page.getByText("Bot 已上线，可以开始对话。", { exact: true })).toBeVisible({ timeout: 30_000 });
      await page.getByRole("button", { name: "开始对话", exact: true }).click();

      // 5. Multi-turn chat through real Hub + managed Bot worker + CustomAcpAdapter + mock ACP stdio process
      const composer = page.locator("textarea.composer-input, textarea[aria-label*='消息'], .composer textarea").first();
      await expect(composer).toBeVisible({ timeout: 15_000 });
      await composer.fill("Please remember TOKEN:ZETA-881");
      await composer.press("Enter");
      await expect(page.getByRole("region", { name: "运行回复" }).getByText("GenericAgent E2E turn 1 remembers ZETA-881")).toBeVisible({ timeout: 30_000 });

      await composer.fill("What token did I give you?");
      await composer.press("Enter");
      await expect(page.getByRole("region", { name: "运行回复" }).getByText("GenericAgent E2E turn 2 remembers ZETA-881")).toBeVisible({ timeout: 30_000 });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: info.outputPath(`custom-acp-chat-${viewport.label}.png`) });
    } finally {
      await f.dispose();
    }
  });
}
