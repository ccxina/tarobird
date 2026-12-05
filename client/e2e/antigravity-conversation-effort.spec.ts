import { expect, test, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AntigravityAcpAdapter } from "../../src/codex/antigravity-acp-adapter.js";
import { ProcessAntigravityAdapter } from "../../src/codex/antigravity-adapter.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { attachGateway } from "../../src/gateway/service.js";
import { hashSecret } from "../../src/hub/auth.js";
import { HubServer } from "../../src/hub/server.js";
import { Bridge, type AccessStoreLike } from "../../src/runtime/bridge.js";
import { SessionManager } from "../../src/runtime/session-manager.js";
import { SessionStore } from "../../src/state/session-store.js";
import { enrollTrusted, loginFor, testDevice } from "../../tests/helpers/pairing-invite.js";
import { enterMobileChat, selectConversation, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

async function pair(page: Page, hub: HubServer) {
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await waitForClientOnline(page);
}

for (const mode of ["acp", "print"] as const) {
  test(`Antigravity presets from composer through ${mode} retain conversation history`, async ({ browser }) => {
    test.setTimeout(120_000);
    const root = await mkdtemp(path.join(os.tmpdir(), "agy-composer-"));
    const stateDir = path.join(root, "bot"), workspace = path.join(stateDir, "workspace");
    const configPath = path.join(stateDir, "config.json"), sessionFile = path.join(stateDir, "session.json");
    const previous = process.env.ANTIGRAVITY_EXECUTABLE;
    const executable = path.resolve("../tests/fixtures/agy-effort-runtime.mjs");
    process.env.ANTIGRAVITY_EXECUTABLE = executable;
    const initial = { engine: "antigravity", model: "gemini-4-neon-xhigh", effort: "xhigh", approvalMode: "full-auto", workspacePath: workspace, locale: "zh" };
    await mkdir(workspace, { recursive: true });
    await writeFile(configPath, JSON.stringify(initial));
    const adapter = mode === "acp"
      ? new AntigravityAcpAdapter(executable, { configPath, workspacePath: workspace, brainDir: path.join(root, "brain") })
      : new ProcessAntigravityAdapter(executable, undefined, undefined, undefined, configPath, workspace);
    const sessions = new SessionStore(sessionFile);
    const access: AccessStoreLike = {
      load: async () => ({ multiChat: true, policy: "allowlist", allowlist: [], pairedUsers: [], pendingPairs: [] }),
      issuePairingCode: async () => { throw new Error("unused"); },
    };
    const bridge = new Bridge(access, new SessionManager(sessions, adapter), adapter);
    const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
    const botId = "agy_bot", secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,?,?,?)",
      [botId, "AGY Bot", hashSecret(secret), initial.engine, initial.model, initial.effort]);
    const gateway = await attachGateway({
      stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance",
      secret, botId, engine: "antigravity", model: initial.model, effort: initial.effort, runtime: createCoreServiceRuntime(), bridge,
    });
    const first = await hub.store.createConversation("owner", [botId], "Preset chat", "preset-chat");
    const second = await hub.store.createConversation("owner", [botId], "Default chat", "default-chat");
    // The screenshot has an explicit High model with an existing XHigh Bot default.
    await hub.store.updateConversationModel("owner", first.id, botId, "gemini-4-hydrogen-high");
    const archived = await hub.store.createConversation("owner", [botId], "Archived chat", "archived-chat");
    await hub.store.updateConversationModel("owner", archived.id, botId, "gemini-4-neon-low");
    await hub.store.updateConversation("owner", archived.id, { archived: true });
    const desktop = await browser.newContext({ locale: "zh-CN", serviceWorkers: "block", viewport: { width: 1360, height: 900 } });
    const phone = await browser.newContext({ locale: "zh-CN", serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await desktop.newPage(), mobile = await phone.newPage();
    const controls = page.locator(".host-workspace:not([hidden]) .composer-model-controls");
    const model = controls.locator(".composer-model-trigger"), effort = controls.locator(".composer-effort-trigger");
    const modelMenu = page.getByRole("group", { name: "此对话模型", exact: true });
    const effortMenu = page.getByRole("group", { name: "此对话思考强度", exact: true });
    const turn = async (tab: Page, text: string, selected: string) => {
      const reply = tab.getByText(`Selected ${selected}`, { exact: true });
      const count = await reply.count();
      await tab.getByLabel("消息", { exact: true }).fill(text);
      await tab.getByRole("button", { name: "发送消息", exact: true }).click();
      await expect.poll(() => reply.count(), { timeout: 15_000 }).toBeGreaterThan(count);
      await expect(tab.locator(".composer-stop")).toHaveCount(0);
    };
    const chooseModel = async (name: string) => {
      await model.click();
      await modelMenu.getByRole("button", { name, exact: true }).click();
    };
    const config = async () => JSON.parse(await readFile(configPath, "utf8"));
    const retained = (text: string) => hub.store.db.get(
      "SELECT id FROM messages WHERE conversation_id=? AND blocks_json LIKE ?", [first.id, `%${text}%`],
    );
    const nativeSession = async () => {
      const turns = (await readFile(path.join(workspace, "fixture-turns.jsonl"), "utf8")).trim().split("\n");
      return JSON.parse(turns.at(-1)!).session;
    };
    try {
      await pair(page, hub);
      await pair(mobile, hub);
      await selectConversation(page, first.title);
      for (const [family, level] of [["Hydrogen", "medium"], ["Neon", "low"]]) {
        const prefix = `gemini-4-${family!.toLowerCase()}`;
        await chooseModel(`Gemini 4 ${family}`);
        await expect(model).toHaveText(`${prefix}-high`);
        await expect(effort).toHaveText("high");
        await effort.click();
        await expect(effortMenu.getByRole("button")).toHaveText(["使用当前模型预设high", "low", "medium", "high", "xhigh"]);
        await expect(effortMenu).not.toContainText("当前模型不支持调节思考强度");
        await effortMenu.getByRole("button", { name: level, exact: true }).click();
        await expect(effort).toHaveText(level!);
        await expect(model).toHaveText(`${prefix}-${level}`);
        await turn(page, `${family} ${level} turn`, `${prefix}-${level}`);
        await effort.click();
        await effortMenu.getByRole("button", { name: /^使用当前模型预设/ }).click();
        await expect(effort).toHaveText("high");
        await turn(page, `${family} restored preset`, `${prefix}-high`);
      }
      const binding = await nativeSession();
      expect(binding).toBeTruthy();
      expect(await config()).toEqual(initial);

      await enterMobileChat(mobile, first.title);
      await mobile.getByRole("button", { name: "更多聊天操作", exact: true }).click();
      const actions = mobile.getByRole("dialog", { name: "聊天操作", exact: true });
      await expect(actions.getByRole("button", { name: "此对话思考强度", exact: true })).toContainText("使用当前模型预设（high）");
      await actions.getByRole("button", { name: "此对话思考强度", exact: true }).click();
      const phoneEffort = mobile.getByRole("dialog", { name: "此对话思考强度", exact: true });
      await phoneEffort.getByRole("button", { name: "xhigh", exact: true }).click();
      await expect(phoneEffort).toHaveCount(0);
      await expect(effort).toHaveText("xhigh");
      await turn(mobile, "Phone changed the preset", "gemini-4-neon-xhigh");
      expect(await nativeSession()).toBe(binding);

      await chooseModel("Gemini 4 Neon");
      await expect(model).toHaveText("gemini-4-neon-xhigh");
      await chooseModel("Gemini 4 Hydrogen");
      await expect(model).toHaveText("gemini-4-hydrogen-xhigh");
      await chooseModel("Gemini 4 Carbon");
      await expect(effort).toHaveText("medium");
      await expect(model).toHaveText("gemini-4-carbon-medium");
      await effort.click();
      await expect(effortMenu.getByRole("button")).toHaveText(["使用当前模型预设medium", "low", "medium", "high"]);
      await page.keyboard.press("Escape");
      await chooseModel("Orchestrator");
      await expect(effort).toHaveText("跟随默认");
      await effort.click();
      await expect(effortMenu).toContainText("当前模型不支持调节思考强度");
      await page.keyboard.press("Escape");
      await turn(page, "Unadjustable model", "gemini-pro-orchestrator");
      expect(await nativeSession()).toBe(binding);
      expect(await retained("Hydrogen medium turn")).toBeTruthy();

      await selectConversation(page, second.title);
      await expect(model).toHaveText(initial.model);
      await expect(effort).toHaveText("xhigh");
      await turn(page, "Independent conversation", initial.model);

      const toggleGlobal = async () => {
        await page.getByRole("button", { name: "设置", exact: true }).click();
        const preferences = page.locator("dialog.preferences-dialog");
        await preferences.getByRole("switch", { name: "全局修改", exact: true }).click();
        await preferences.getByRole("button", { name: "关闭设置", exact: true }).click();
      };
      await toggleGlobal();
      await effort.click();
      const globalMenu = page.getByRole("group", { name: "思考强度（全局修改）", exact: true });
      await expect(globalMenu.getByRole("button", { name: "medium", exact: true })).toBeDisabled();
      const device = testDevice("fixture-api");
      await enrollTrusted(hub.auth, device);
      const { token } = await loginFor(hub.auth, device);
      const rejected = await fetch(`${hub.url}/api/conversations/${second.id}/effort`, {
        method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ botId, scope: "global", effort: "medium" }),
      });
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toMatchObject({ error: "effort_incompatible" });
      expect(await config()).toEqual(initial);
      await page.keyboard.press("Escape");

      await toggleGlobal();
      await selectConversation(page, first.title);
      await chooseModel("Gemini 4 Hydrogen");
      await expect(model).toHaveText("gemini-4-hydrogen-high");
      await effort.click();
      await effortMenu.getByRole("button", { name: "low", exact: true }).click();
      await expect(model).toHaveText("gemini-4-hydrogen-low");
      await selectConversation(page, second.title);
      await toggleGlobal();
      await effort.click();
      await globalMenu.getByRole("button", { name: "medium", exact: true }).click();
      await expect(model).toHaveText("gemini-4-neon-medium");
      await expect(effort).toHaveText("medium");
      expect(await config()).toMatchObject({ model: "gemini-4-neon-medium" });
      expect((await config()).effort).toBeUndefined();
      await turn(page, "New Bot default", "gemini-4-neon-medium");
      await selectConversation(page, first.title);
      await expect(model).toHaveText("gemini-4-hydrogen-medium");
      await expect(effort).toHaveText("medium");
      await turn(page, "Global effort in an overridden family", "gemini-4-hydrogen-medium");
      expect(await nativeSession()).toBe(binding);
      expect((await hub.store.conversation("owner", first.id)).effortOverrides).toBeUndefined();
      const archivedState = await hub.store.conversation("owner", archived.id);
      expect(archivedState.archived).toBe(true);
      expect(archivedState.modelOverrides).toEqual({ [botId]: "gemini-4-neon-medium" });
      await hub.store.updateConversation("owner", archived.id, { archived: false });
      await page.reload();
      await waitForClientOnline(page);
      await selectConversation(page, archived.title);
      await expect(model).toHaveText("gemini-4-neon-medium");
      await expect(effort).toHaveText("medium");
      await turn(page, "Reopened conversation", "gemini-4-neon-medium");
      await selectConversation(page, first.title);
      expect(await retained("Phone changed the preset")).toBeTruthy();

      // Bot settings retain a local level across compatible families and
      // clear it when the new default family does not offer that level.
      await toggleGlobal();
      await selectConversation(page, second.title);
      const botModelUrl = `${hub.url}/api/bots/${botId}/model`;
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const updateBotModel = async (model: string) => {
        const read = await fetch(botModelUrl, { headers });
        const { revision } = await read.json();
        const changed = await fetch(botModelUrl, { method: "PUT", headers,
          body: JSON.stringify({ revision, model, effort: "" }) });
        expect(changed.ok).toBe(true);
      };
      await effort.click();
      await effortMenu.getByRole("button", { name: "low", exact: true }).click();
      await updateBotModel("gemini-4-hydrogen-high");
      await expect(model).toHaveText("gemini-4-hydrogen-low");
      await expect(effort).toHaveText("low");
      await turn(page, "Compatible Bot family change", "gemini-4-hydrogen-low");
      await effort.click();
      await effortMenu.getByRole("button", { name: "xhigh", exact: true }).click();
      await expect(model).toHaveText("gemini-4-hydrogen-xhigh");
      await updateBotModel("gemini-4-carbon-medium");
      await expect(model).toHaveText("gemini-4-carbon-medium");
      await expect(effort).toHaveText("medium");
      expect((await hub.store.conversation("owner", second.id)).effortOverrides).toBeUndefined();
      await turn(page, "Bot family changed independently", "gemini-4-carbon-medium");
      await effort.click();
      await effortMenu.getByRole("button", { name: "high", exact: true }).click();
      await updateBotModel("gemini-pro-orchestrator");
      await expect(model).toHaveText("gemini-pro-orchestrator");
      await expect(effort).toHaveText("跟随默认");
      expect((await hub.store.conversation("owner", second.id)).effortOverrides).toBeUndefined();
    } finally {
      await desktop.close();
      await phone.close();
      await gateway.disconnect();
      await adapter.destroy();
      await hub.close();
      if (previous === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE;
      else process.env.ANTIGRAVITY_EXECUTABLE = previous;
      await rm(root, { recursive: true, force: true });
    }
  });
}
