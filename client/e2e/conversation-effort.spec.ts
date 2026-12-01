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

test("per-conversation reasoning effort override works on desktop & phone, syncs across two paired devices, preserves Bot default, and handles unsupported models cleanly (#343)", async ({ browser }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tb-conv-effort-e2e-"));
  const codexDir = path.join(root, "codex");
  const haikuDir = path.join(root, "haiku");
  await mkdir(codexDir, { recursive: true });
  await mkdir(haikuDir, { recursive: true });
  const codexInitial = { engine: "codex", model: "gpt-5.4", effort: "medium", locale: "zh" };
  const haikuInitial = { engine: "claude", model: "haiku", locale: "zh" };
  await writeFile(path.join(codexDir, "config.json"), JSON.stringify(codexInitial));
  await writeFile(path.join(haikuDir, "config.json"), JSON.stringify(haikuInitial));

  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  await hub.profile.update({ name: "示例主机", revision: (await hub.profile.read()).revision });
  const codexSecret = randomBytes(32).toString("base64url");
  const haikuSecret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-5.4','medium')", ["codex_bot", "Codex Bot", hashSecret(codexSecret)]);
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'claude','haiku','')", ["haiku_bot", "Haiku Bot", hashSecret(haikuSecret)]);

  const gwCodex = await attachGateway({
    stateDir: codexDir,
    url: hub.instanceUrl.replace("http", "ws") + "/instance",
    secret: codexSecret,
    botId: "codex_bot",
    engine: "codex",
    model: "gpt-5.4",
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

  try {
    await pairPage(desktopPage, hub);
    await pairPage(phonePage, hub);

    // 1. Desktop: open Chat A, verify effective effort is Medium (Bot default), override to High.
    await openChat(desktopPage, chatA.title);
    const controls = desktopPage.locator(".host-workspace:not([hidden]) .composer-model-controls");
    const effortBtn = controls.locator(".composer-effort-trigger");
    await expect(effortBtn).toHaveText("medium");
    await expect(effortBtn).not.toHaveAttribute("data-conversation-override", "true");

    await effortBtn.click();
    const effortMenu = desktopPage.getByRole("group", { name: "此对话思考强度", exact: true });
    await expect(effortMenu).toContainText("仅影响当前对话");
    await expect(effortMenu.getByRole("button", { name: /^使用 Bot 默认/ })).toHaveAttribute("aria-pressed", "true");
    await expect(effortMenu.getByRole("button", { name: "ultra", exact: true })).toHaveCount(0);
    await effortMenu.getByRole("button", { name: "high", exact: true }).click();
    await expect(effortMenu).toHaveCount(0);
    await expect(effortBtn).toHaveText("high");
    await expect(effortBtn).toHaveAttribute("data-conversation-override", "true");

    // Bot config.json is completely untouched (still Medium, gpt-5.4).
    expect(JSON.parse(await readFile(path.join(codexDir, "config.json"), "utf8"))).toEqual(codexInitial);

    // Chat B still shows Medium (inheriting Bot default).
    await openChat(desktopPage, chatB.title);
    await expect(effortBtn).toHaveText("medium");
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

    // 2. Second paired device (Phone portrait 390x844): reopen Chat A, verify High is synced, then clear back to Use Bot default.
    const chatsTab = phonePage.getByRole("tab", { name: "对话" }).or(phonePage.getByRole("button", { name: "按对话", exact: true })).first();
    if (await chatsTab.isVisible().catch(() => false)) await chatsTab.click();
    await phonePage.locator(".mobile-chat-item, .conversation-row, button").filter({ hasText: chatA.title }).first().click();
    await expect(phonePage.locator(".host-workspace:not([hidden]) .conversation-header")).toContainText(chatA.title);
    await phonePage.locator(".host-workspace:not([hidden]) .conversation-header").getByRole("button", { name: "更多聊天操作", exact: true }).click();
    const actionsDialog = phonePage.getByRole("dialog", { name: "聊天操作", exact: true });
    const phoneEffortBtn = actionsDialog.getByRole("button", { name: "此对话思考强度", exact: true });
    await expect(phoneEffortBtn).toContainText("high · 覆盖 Bot 默认");
    await phoneEffortBtn.click();

    const phoneEffortDialog = phonePage.getByRole("dialog", { name: "此对话思考强度", exact: true });
    await expect(phoneEffortDialog).toContainText("当前生效：high · 此对话覆盖");
    await phoneEffortDialog.getByRole("button", { name: /^使用 Bot 默认/ }).click();
    await expect(phoneEffortDialog).toHaveCount(0);

    // Desktop live-receives the cleared override on Chat A -> returns to Medium.
    await openChat(desktopPage, chatA.title);
    await expect(effortBtn).toHaveText("medium");
    await expect(effortBtn).not.toHaveAttribute("data-conversation-override", "true");
    expect(JSON.parse(await readFile(path.join(codexDir, "config.json"), "utf8"))).toEqual(codexInitial);
  } finally {
    await desktopCtx.close();
    await phoneCtx.close();
    await gwCodex.disconnect();
    await gwHaiku.disconnect();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
