import { test, expect, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { attachGateway } from "../../src/gateway/service.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { fixtureInvitation } from "./fixtures/pairing-invite.js";
import { pairingLink } from "../src/pairing-link.js";

async function pairPage(page: Page, hub: HubServer) {
  await page.goto(hub.url);
  const invitation = await fixtureInvitation(hub);
  await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
  await page.getByLabel("配对信息", { exact: true }).fill(
    pairingLink({ v: 1, kind: "connect", hubPublicKey: hub.auth.publicKey, invite: invitation.invite, routes: [{ name: "Direct", url: hub.url }] }),
  );
  await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await expect(page.locator(".host-workspace:not([hidden]) .connection-pill.online")).toBeAttached();
}

async function openChat(page: Page, title: string) {
  const row = page.locator(".conversation-row").filter({ has: page.getByText(title, { exact: true }) }).first();
  await row.click();
  await expect(page.locator(".host-workspace:not([hidden]) .conversation-header")).toContainText(title);
}

test("per-conversation model & effort with Settings Global changes switch work on desktop & phone, sync across paired devices, reset independently, and clear overrides without resurrection (#343)", async ({ browser }) => {
  test.setTimeout(90_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "tb-conv-effort-e2e-"));
  const codexDir = path.join(root, "codex");
  const haikuDir = path.join(root, "haiku");
  const codexHome = path.join(root, "cli");
  const keys = ["CODEX_HOME", "CODEX_EXECUTABLE", "TAROBOT_MODEL_DISCOVERY", "CLAUDE_EXECUTABLE"] as const;
  const previous = keys.map(key => process.env[key]);
  await mkdir(codexHome);
  await writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "fixture" }));
  process.env.CODEX_HOME = codexHome;
  process.env.CODEX_EXECUTABLE = path.resolve("../tests/fixtures/codex-picker-probe.mjs");
  process.env.CLAUDE_EXECUTABLE = path.join(root, "missing-claude");
  process.env.TAROBOT_MODEL_DISCOVERY = "1";
  await mkdir(path.join(codexDir, "workspace"), { recursive: true });
  await mkdir(haikuDir, { recursive: true });
  const codexInitial = { engine: "codex", model: "gpt-6.1-sol", effort: "medium", locale: "zh" };
  const haikuInitial = { engine: "claude", model: "haiku", locale: "zh" };
  await writeFile(path.join(codexDir, "config.json"), JSON.stringify(codexInitial));
  await writeFile(path.join(haikuDir, "config.json"), JSON.stringify(haikuInitial));

  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  await hub.profile.update({ name: "示例主机", revision: (await hub.profile.read()).revision });
  const codexSecret = randomBytes(32).toString("base64url");
  const haikuSecret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-6.1-sol','medium')", ["codex_bot", "Codex Bot", hashSecret(codexSecret)]);
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'claude','haiku','')", ["haiku_bot", "Haiku Bot", hashSecret(haikuSecret)]);

  const gwCodex = await attachGateway({
    stateDir: codexDir,
    url: hub.instanceUrl.replace("http", "ws") + "/instance",
    secret: codexSecret,
    botId: "codex_bot",
    engine: "codex",
    model: "gpt-6.1-sol",
    effort: "medium",
    runtime: createCoreServiceRuntime(),
    bridge: { handleAuthorizedMessage: async () => ({ text: "ok" }) },
  });
  const gwHaiku = await attachGateway({
    stateDir: haikuDir,
    url: hub.instanceUrl.replace("http", "ws") + "/instance",
    secret: haikuSecret,
    botId: "haiku_bot",
    engine: "claude",
    model: "haiku",
    effort: "",
    runtime: createCoreServiceRuntime(),
    bridge: { handleAuthorizedMessage: async () => ({ text: "ok" }) },
  });

  const chatA = await hub.store.createConversation("owner", ["codex_bot"], "Investigation A", "chat-a");
  const chatB = await hub.store.createConversation("owner", ["codex_bot"], "Quick Chat B", "chat-b");
  const chatHaiku = await hub.store.createConversation("owner", ["haiku_bot"], "Haiku Chat", "chat-haiku");

  const desktopCtx = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: "zh-CN", serviceWorkers: "block" });
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "zh-CN", serviceWorkers: "block", hasTouch: true, isMobile: true });
  const desktopPage = await desktopCtx.newPage();
  const phonePage = await phoneCtx.newPage();

  const toggleGlobalChanges = async (page: Page, expectedNext: boolean) => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settingsDialog = page.locator("dialog.preferences-dialog");
    await expect(settingsDialog).toBeVisible();
    const toggle = settingsDialog.getByRole("switch", { name: "全局修改", exact: true });
    await expect(toggle).toHaveAttribute("aria-checked", expectedNext ? "false" : "true");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", expectedNext ? "true" : "false");
    await settingsDialog.getByRole("button", { name: "关闭设置", exact: true }).click();
    await expect(settingsDialog).toBeHidden();
  };

  try {
    await pairPage(desktopPage, hub);
    await pairPage(phonePage, hub);

    // 0. Settings -> Global changes defaults to OFF; toggling ON -> OFF alone makes zero writes!
    await toggleGlobalChanges(desktopPage, true);
    await toggleGlobalChanges(desktopPage, false);
    expect(JSON.parse(await readFile(path.join(codexDir, "config.json"), "utf8"))).toEqual(codexInitial);
    expect((await hub.store.conversation("owner", chatA.id)).modelOverrides).toBeUndefined();
    expect((await hub.store.conversation("owner", chatA.id)).effortOverrides).toBeUndefined();

    // 1. Global OFF: Desktop sets BOTH model (gpt-6-astra) and effort (high) on Chat A; Bot default and Chat B stay gpt-6.1-sol / medium.
    await openChat(desktopPage, chatA.title);
    const controls = desktopPage.locator(".host-workspace:not([hidden]) .composer-model-controls");
    const modelBtn = controls.locator(".composer-model-trigger");
    const effortBtn = controls.locator(".composer-effort-trigger");
    await expect(modelBtn).toHaveText("gpt-6.1-sol");
    await expect(effortBtn).toHaveText("medium");
    await expect(modelBtn).not.toHaveAttribute("data-conversation-override", "true");
    await expect(effortBtn).not.toHaveAttribute("data-conversation-override", "true");

    await modelBtn.click();
    const modelMenu = desktopPage.getByRole("group", { name: "此对话模型", exact: true });
    await expect(modelMenu).toContainText("仅影响当前对话");
    await expect(modelMenu.getByRole("button", { name: /^使用 Bot 默认/ })).toHaveAttribute("aria-pressed", "true");
    await modelMenu.getByRole("button", { name: /^gpt-6-astra\b/ }).click();
    await expect(modelMenu).toHaveCount(0);
    await expect(modelBtn).toHaveText("gpt-6-astra");
    await expect(modelBtn).toHaveAttribute("data-conversation-override", "true");

    await effortBtn.click();
    const effortMenu = desktopPage.getByRole("group", { name: "此对话思考强度", exact: true });
    await expect(effortMenu).toContainText("仅影响当前对话");
    await expect(effortMenu.getByRole("button", { name: /^使用 Bot 默认/ })).toHaveAttribute("aria-pressed", "true");
    await effortMenu.getByRole("button", { name: "high", exact: true }).click();
    await expect(effortMenu).toHaveCount(0);
    await expect(effortBtn).toHaveText("high");
    await expect(effortBtn).toHaveAttribute("data-conversation-override", "true");
    // The override shows as bold text, not a ring that stays after focus has moved on.
    await effortBtn.evaluate(button => (button as HTMLButtonElement).blur());
    await expect(effortBtn).toHaveCSS("box-shadow", "none");
    await expect(effortBtn).toHaveCSS("font-weight", "600");

    // Bot config.json is untouched; Chat B still shows Bot defaults (gpt-6.1-sol / medium).
    expect(JSON.parse(await readFile(path.join(codexDir, "config.json"), "utf8"))).toEqual(codexInitial);
    await openChat(desktopPage, chatB.title);
    await expect(modelBtn).toHaveText("gpt-6.1-sol");
    await expect(effortBtn).toHaveText("medium");
    await expect(modelBtn).not.toHaveAttribute("data-conversation-override", "true");
    await expect(effortBtn).not.toHaveAttribute("data-conversation-override", "true");

    // Unsupported model (Claude haiku) offers no adjustable levels and does not mutate Bot config.
    await openChat(desktopPage, chatHaiku.title);
    await effortBtn.click();
    const haikuMenu = desktopPage.getByRole("group", { name: "此对话思考强度", exact: true });
    await expect(haikuMenu).toContainText("当前模型不支持调节思考强度");
    await expect(haikuMenu.getByRole("button", { name: "high", exact: true })).toHaveCount(0);
    await desktopPage.keyboard.press("Escape");
    await expect(haikuMenu).toHaveCount(0);
    expect(JSON.parse(await readFile(path.join(haikuDir, "config.json"), "utf8"))).toEqual(haikuInitial);

    // 2. Second paired device (Phone 390x844): reopen Chat A, verify BOTH model & effort synced, then reset ONLY model -> effort stays high!
    const chatsTab = phonePage.getByRole("tab", { name: "对话" }).or(phonePage.getByRole("button", { name: "按对话", exact: true })).first();
    if (await chatsTab.isVisible().catch(() => false)) await chatsTab.click();
    await phonePage.locator(".mobile-chat-item, .conversation-row, button").filter({ hasText: chatA.title }).first().click();
    await expect(phonePage.locator(".host-workspace:not([hidden]) .conversation-header")).toContainText(chatA.title);
    await phonePage.locator(".host-workspace:not([hidden]) .conversation-header").getByRole("button", { name: "更多聊天操作", exact: true }).click();
    const actionsDialog = phonePage.getByRole("dialog", { name: "聊天操作", exact: true });
    await expect(actionsDialog.getByRole("button", { name: "此对话模型", exact: true })).toContainText("gpt-6-astra · 覆盖 Bot 默认");
    await expect(actionsDialog.getByRole("button", { name: "此对话思考强度", exact: true })).toContainText("high · 覆盖 Bot 默认");

    const phoneRead = phonePage.waitForRequest(request => new URL(request.url()).pathname === "/api/bots/codex_bot/codex-model");
    await actionsDialog.getByRole("button", { name: "此对话模型", exact: true }).click();
    expect(new URL((await phoneRead).url()).searchParams.get("view")).toBeTruthy();
    const phoneModelDialog = phonePage.getByRole("dialog", { name: "此对话模型", exact: true });
    await expect(phoneModelDialog).toContainText("当前生效：gpt-6-astra · 此对话覆盖");
    await expect(phoneModelDialog.getByRole("button", { name: /^gpt-6-astra/ })).toBeEnabled();
    const phoneWrite = phonePage.waitForRequest(request => request.method() === "PUT" && new URL(request.url()).pathname.endsWith("/model"));
    await phoneModelDialog.getByRole("button", { name: /^使用 Bot 默认/ }).click();
    const receipt = new URL((await phoneWrite).url()).searchParams;
    expect(receipt.get("view")).toBeTruthy();
    expect(receipt.get("catalogRevision")).toMatch(/^[a-f0-9]{64}$/);
    await expect(phoneModelDialog).toHaveCount(0);

    // Desktop live-receives model reset on Chat A -> model returns to gpt-6.1-sol while effort stays high!
    await openChat(desktopPage, chatA.title);
    await expect(modelBtn).toHaveText("gpt-6.1-sol");
    await expect(modelBtn).not.toHaveAttribute("data-conversation-override", "true");
    await expect(effortBtn).toHaveText("high");
    await expect(effortBtn).toHaveAttribute("data-conversation-override", "true");

    // Put gpt-6-astra back on Chat A so A has BOTH model & effort overrides before testing Global changes ON!
    await modelBtn.click();
    await desktopPage.getByRole("group", { name: "此对话模型", exact: true }).getByRole("button", { name: /^gpt-6-astra\b/ }).click();
    await expect(modelBtn).toHaveText("gpt-6-astra");

    // 3. Turn Settings -> Global changes ON:
    await toggleGlobalChanges(desktopPage, true);

    // 3a. From Chat B, pick model "gpt-6.1-sol" (WHICH ALREADY EQUALS BOT DEFAULT!):
    // MUST still clear Chat A's model override while keeping Chat A's compatible effort=high!
    await openChat(desktopPage, chatB.title);
    await modelBtn.click();
    const globalModelMenu = desktopPage.getByRole("group", { name: "选择模型（全局修改）", exact: true });
    await expect(globalModelMenu).toContainText("全局修改已开启");
    await globalModelMenu.getByRole("button", { name: /^gpt-6\.1-sol\b/ }).first().click();
    await expect(globalModelMenu).toHaveCount(0);
    await openChat(desktopPage, chatA.title);
    await expect(modelBtn).toHaveText("gpt-6.1-sol");
    await expect(modelBtn).not.toHaveAttribute("data-conversation-override", "true");
    await expect(effortBtn).toHaveText("high");
    await expect(effortBtn).toHaveAttribute("data-conversation-override", "true");

    // 3b. Give Chat A a local model override again, then with Global ON set effort=low from B:
    await hub.store.updateConversationModel("owner", chatA.id, "codex_bot", "gpt-6-astra");
    await openChat(desktopPage, chatB.title);
    await effortBtn.click();
    const globalEffortMenu = desktopPage.getByRole("group", { name: "思考强度（全局修改）", exact: true });
    await expect(globalEffortMenu).toContainText("全局修改已开启");
    await globalEffortMenu.getByRole("button", { name: "low", exact: true }).click();
    await expect(globalEffortMenu).toHaveCount(0);

    // Bot default effort is now "low"; Chat A kept model=gpt-6-astra and its effort became "low" (override cleared)!
    expect(JSON.parse(await readFile(path.join(codexDir, "config.json"), "utf8"))).toMatchObject({ model: "gpt-6.1-sol", effort: "low" });
    await openChat(desktopPage, chatA.title);
    await expect(modelBtn).toHaveText("gpt-6-astra");
    await expect(effortBtn).toHaveText("low");
    await expect(effortBtn).not.toHaveAttribute("data-conversation-override", "true");

    // 3c. Turn Global changes OFF -> local edit on Chat B does NOT resurrect Chat A's old effort=high!
    await toggleGlobalChanges(desktopPage, false);
    await openChat(desktopPage, chatB.title);
    await effortBtn.click();
    await desktopPage.getByRole("group", { name: "此对话思考强度", exact: true }).getByRole("button", { name: "high", exact: true }).click();
    await expect(effortBtn).toHaveText("high");
    await openChat(desktopPage, chatA.title);
    await expect(effortBtn).toHaveText("low");
    await expect(effortBtn).not.toHaveAttribute("data-conversation-override", "true");
  } finally {
    await desktopCtx.close();
    await phoneCtx.close();
    await gwCodex.disconnect();
    await gwHaiku.disconnect();
    await hub.close();
    for (const [i, key] of keys.entries()) {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    }
    await rm(root, { recursive: true, force: true });
  }
});
