import { test, expect, type Page, type Locator } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HOST_PROFILE_KEY } from "../../src/hub/host-profile.js";
import { HubServer } from "../../src/hub/server.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { setListOption, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test.use({ serviceWorkers: "block", actionTimeout: 15_000 });

const workspace = (page: Page) => page.locator(".host-workspace:not([hidden])");
const sidebar = (page: Page) => workspace(page).locator(".sidebar");
const botSettingsDialog = (page: Page) => page.getByRole("dialog", { name: "Bot 设置", exact: true });
const groupSettingsDialog = (page: Page) => page.getByRole("dialog", { name: "群组设置", exact: true });
const avatarEditorDialog = (page: Page) => page.getByRole("dialog", { name: /^编辑(对话|群)头像$/ });
const hostKey = (hub: HubServer) => `hub_${createHash("sha256").update(Buffer.from(hub.auth.publicKey, "base64")).digest("hex")}`;

async function pairHost(page: Page, hub: HubServer, name: string, add = false, approveUser = "owner") {
  await hub.store.db.run(
    "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
    [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })],
  );
  if (add) {
    await clickAppAction(page, "连接另一台主机");
  } else {
    await page.goto(hub.url);
  }
  await page.getByLabel("主机名称", { exact: true }).fill(name);
  await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  const code = await page.getByLabel("配对码", { exact: true }).innerText();
  await hub.auth.approve(code, "local-owner", approveUser);
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await waitForClientOnline(page);
  await showDisconnectedBots(page);
}

async function rightClickAvatar(row: Locator) {
  const avatar = row.locator(".avatar").first();
  await expect(avatar).toBeVisible();
  await avatar.click({ button: "right" });
}

test("By conversation avatar right-click opens Bot settings for clicked direct/group row, preserves selection, focus, edit-avatar and left-click", async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "avatar-bot-settings-single-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  try {
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine) VALUES('alpha','研究助手','fixture','codex'),('beta','写作助手','fixture','claude')",
    );
    const chatA = await hub.store.createConversation("owner", ["alpha"], "方案讨论", "chat-a");
    const chatB = await hub.store.createConversation("owner", ["beta"], "周报整理", "chat-b");
    const groupG = await hub.store.createConversation("owner", ["alpha", "beta"], "项目协作群", "group-g", { type: "group" });
    const unassigned = await hub.store.createConversation("owner", ["alpha"], "已删 Bot 历史", "unassigned");
    await hub.store.db.run("DELETE FROM conversation_members WHERE conversation_id=? AND member_type='bot'", [unassigned.id]);

    await pairHost(page, hub, "主工作站");
    await sidebar(page).getByRole("button", { name: "按对话", exact: true }).click();

    const rowA = sidebar(page).locator(`.conversation-row[data-conversation-id="${chatA.id}"]`);
    const rowB = sidebar(page).locator(`.conversation-row[data-conversation-id="${chatB.id}"]`);
    const rowG = sidebar(page).locator(`.conversation-row[data-conversation-id="${groupG.id}"]`);
    const rowU = sidebar(page).locator(`.conversation-row[data-conversation-id="${unassigned.id}"]`);

    // Open conversation A and keep an unsent draft there.
    await rowA.click();
    await expect(rowA).toHaveAttribute("aria-current", "page");
    const composer = workspace(page).getByRole("textbox", { name: "消息", exact: true });
    await composer.fill("保留在 A 的草稿");

    // 1. Direct conversation B avatar right-click -> Bot settings targets B's Bot on the host.
    await rightClickAvatar(rowB);
    const directMenu = page.getByRole("menu", { name: "对话操作", exact: true });
    await expect(directMenu.getByRole("menuitem", { name: "Bot 设置", exact: true })).toBeEnabled();
    await expect(directMenu.getByRole("menuitem", { name: "设置对话头像", exact: true })).toBeEnabled();
    await page.screenshot({ path: info.outputPath("direct-avatar-menu.png"), animations: "disabled" });
    await directMenu.getByRole("menuitem", { name: "Bot 设置", exact: true }).click();

    const settings = botSettingsDialog(page);
    await expect(settings).toBeVisible();
    await expect(settings).toContainText("运行于 主工作站");
    await expect(settings.locator(".bot-name-setting strong")).toHaveText("写作助手");
    await expect(settings.locator(".dashboard-config dd")).toHaveText("claude");
    await expect(settings.getByRole("combobox", { name: "选择要调整的 Bot", exact: true })).toHaveCount(0);
    // Selected chat A and its draft remain untouched.
    await expect(rowA).toHaveAttribute("aria-current", "page");
    await expect(composer).toHaveValue("保留在 A 的草稿");

    // Closing via Close button returns focus to invoking row B.
    await settings.getByRole("button", { name: "关闭 Bot 设置", exact: true }).click();
    await expect(settings).toHaveCount(0);
    await expect(rowB).toBeFocused();
    await expect(rowA).toHaveAttribute("aria-current", "page");
    await expect(composer).toHaveValue("保留在 A 的草稿");

    // Re-open via avatar right-click, rename B's Bot to verify real mutation on B's Bot, then close via Escape.
    await rightClickAvatar(rowB);
    await directMenu.getByRole("menuitem", { name: "Bot 设置", exact: true }).click();
    await settings.getByRole("button", { name: "修改 Bot 名称", exact: true }).click();
    const renameBot = page.getByRole("dialog", { name: "修改 Bot 名称", exact: true });
    await renameBot.getByLabel("Bot 名称", { exact: true }).fill("周报写作助手");
    await renameBot.getByRole("button", { name: "保存", exact: true }).click();
    await expect(renameBot).toHaveCount(0);
    await expect(settings.locator(".bot-name-setting strong")).toHaveText("周报写作助手");
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await expect(rowB).toBeFocused();
    expect(await hub.store.botName("owner", "beta")).toEqual({ name: "周报写作助手" });
    expect(await hub.store.botName("owner", "alpha")).toEqual({ name: "研究助手" });

    // 2. Group G avatar right-click -> retains Group settings & edit group avatar, and Bot settings offers Bot choice.
    await rightClickAvatar(rowG);
    const groupMenu = page.getByRole("menu", { name: "群组操作", exact: true });
    await expect(groupMenu.getByRole("menuitem", { name: "群组设置", exact: true })).toBeEnabled();
    await expect(groupMenu.getByRole("menuitem", { name: "Bot 设置", exact: true })).toBeEnabled();
    await expect(groupMenu.getByRole("menuitem", { name: "设置群头像", exact: true })).toBeEnabled();
    await page.screenshot({ path: info.outputPath("group-avatar-menu.png"), animations: "disabled" });
    await groupMenu.getByRole("menuitem", { name: "Bot 设置", exact: true }).click();

    await expect(settings).toBeVisible();
    await expect(settings).toContainText("运行于 主工作站");
    const picker = settings.getByRole("combobox", { name: "选择要调整的 Bot", exact: true });
    await expect(picker).toHaveValue("alpha");
    await expect(settings.locator(".bot-name-setting strong")).toHaveText("研究助手");
    await expect(settings.locator(".dashboard-config dd")).toHaveText("codex");
    await picker.selectOption("beta");
    await expect(settings.locator(".bot-name-setting strong")).toHaveText("周报写作助手");
    await expect(settings.locator(".dashboard-config dd")).toHaveText("claude");
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await expect(rowG).toBeFocused();
    await expect(rowA).toHaveAttribute("aria-current", "page");

    // Retaining Group settings action from the same menu.
    await rightClickAvatar(rowG);
    await groupMenu.getByRole("menuitem", { name: "群组设置", exact: true }).click();
    await expect(groupSettingsDialog(page)).toBeVisible();
    await groupSettingsDialog(page).getByRole("button", { name: "关闭群组设置", exact: true }).click();
    await expect(groupSettingsDialog(page)).toHaveCount(0);
    await expect(rowG).toBeFocused();

    // 3. Unassigned / deleted-Bot row keeps Bot settings disabled without errors.
    await rightClickAvatar(rowU);
    await expect(directMenu.getByRole("menuitem", { name: "Bot 设置", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(rowU).toBeFocused();

    // 4. Existing edit-avatar action and normal left-click navigation remain usable.
    await rightClickAvatar(rowB);
    await directMenu.getByRole("menuitem", { name: "设置对话头像", exact: true }).click();
    await expect(avatarEditorDialog(page)).toBeVisible();
    await avatarEditorDialog(page).getByRole("button", { name: "关闭头像编辑", exact: true }).click();
    await expect(avatarEditorDialog(page)).toHaveCount(0);
    await expect(rowB).toBeFocused();
    await expect(rowA).toHaveAttribute("aria-current", "page");

    await rowB.locator(".avatar").click();
    await expect(rowB).toHaveAttribute("aria-current", "page");
    await expect(workspace(page).getByRole("heading", { name: "周报整理", exact: true, level: 1 })).toBeVisible();

    // 5. Switching back to By Bot keeps conversation menus free of duplicate Bot settings.
    await sidebar(page).getByRole("button", { name: "按 Bot", exact: true }).click();
    await sidebar(page).locator(`.conversation-row[data-conversation-id="${chatB.id}"]`).click({ button: "right" });
    await expect(directMenu.getByRole("menuitem", { name: "Bot 设置", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");

    expect(errors).toEqual([]);
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("combined and grouped multi-host By conversation sidebars target the clicked row's Bot and Host with identical IDs", async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "avatar-bot-settings-multi-"));
  const hostA = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const hostB = await HubServer.start({ stateDir: path.join(root, "b"), clientDir: path.resolve("dist"), origins: [hostA.url] });
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  try {
    // Seed identical conversation ID and Bot ID on both Hosts, with distinct names and engines.
    await hostA.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine) VALUES('alpha','甲机助手','fixture','codex')",
    );
    await hostA.store.db.run(
      "INSERT INTO conversations(id,type,title,owner_id,created_at,client_action_id) VALUES('same_chat','direct','甲机同名对话','owner',2000,'same')",
    );
    await hostA.store.db.run(
      "INSERT INTO conversation_members VALUES('same_chat','user','owner',0),('same_chat','bot','alpha',0)",
    );

    await hostB.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine) VALUES('alpha','乙机助手','fixture','claude'),('beta','乙机副手','fixture','kimi')",
    );
    await hostB.store.db.run(
      "INSERT INTO conversations(id,type,title,owner_id,created_at,client_action_id) VALUES('same_chat','direct','乙机同名对话','owner',1000,'same')",
    );
    await hostB.store.db.run(
      "INSERT INTO conversation_members VALUES('same_chat','user','owner',0),('same_chat','bot','alpha',0)",
    );
    const groupB = await hostB.store.createConversation("owner", ["alpha", "beta"], "乙机多 Bot 群", "group-b", { type: "group" });

    await pairHost(page, hostA, "主机甲");
    await pairHost(page, hostB, "主机乙", true);

    await sidebar(page).getByRole("button", { name: "按对话", exact: true }).click();
    // Ensure combined multi-host sidebar (default: not grouped by host).
    await expect(sidebar(page).locator(".combined-sidebar")).toBeVisible();

    const hostARow = sidebar(page).locator(`[data-host-id="${hostKey(hostA)}"] .conversation-row[data-conversation-id="same_chat"]`);
    const hostBRow = sidebar(page).locator(`[data-host-id="${hostKey(hostB)}"] .conversation-row[data-conversation-id="same_chat"]`);
    const hostBGroup = sidebar(page).locator(`[data-host-id="${hostKey(hostB)}"] .conversation-row[data-conversation-id="${groupB.id}"]`);

    // Select Host A's conversation A and enter a draft.
    await hostARow.click();
    await expect(hostARow).toHaveAttribute("aria-current", "page");
    const composer = workspace(page).getByRole("textbox", { name: "消息", exact: true });
    await composer.fill("留在主机甲的草稿");

    // Right-click Host B's same_chat avatar in the combined sidebar while Host A is open.
    await rightClickAvatar(hostBRow);
    await page.getByRole("menuitem", { name: "Bot 设置", exact: true }).click();

    const settings = botSettingsDialog(page);
    await expect(settings).toBeVisible();
    await expect(settings).toContainText("运行于 主机乙");
    await expect(settings.locator(".bot-name-setting strong")).toHaveText("乙机助手");
    await expect(settings.locator(".dashboard-config dd")).toHaveText("claude");
    await expect(hostARow).toHaveAttribute("aria-current", "page");
    await expect(composer).toHaveValue("留在主机甲的草稿");
    await page.screenshot({ path: info.outputPath("combined-multi-host-bot-settings.png"), animations: "disabled" });

    // Mutate Host B's Bot name and trigger live row reordering on Host B while dialog stays open.
    await settings.getByRole("button", { name: "修改 Bot 名称", exact: true }).click();
    const renameBot = page.getByRole("dialog", { name: "修改 Bot 名称", exact: true });
    await renameBot.getByLabel("Bot 名称", { exact: true }).fill("乙机已改名");
    await renameBot.getByRole("button", { name: "保存", exact: true }).click();
    await expect(renameBot).toHaveCount(0);
    await expect(settings.locator(".bot-name-setting strong")).toHaveText("乙机已改名");

    await hostB.store.publishBotMessage("alpha", {
      conversationId: "same_chat",
      status: "complete",
      blocks: [{ type: "text", text: "触发合并侧栏行重排" }],
    });
    await expect.poll(() => settings.evaluate((node) => node.matches(":modal"))).toBe(true);

    await settings.getByRole("button", { name: "关闭 Bot 设置", exact: true }).click();
    await expect(settings).toHaveCount(0);
    await expect(hostBRow).toBeFocused();
    await expect(hostARow).toHaveAttribute("aria-current", "page");
    await expect(composer).toHaveValue("留在主机甲的草稿");
    expect(await hostB.store.botName("owner", "alpha")).toEqual({ name: "乙机已改名" });
    expect(await hostA.store.botName("owner", "alpha")).toEqual({ name: "甲机助手" });

    // Multi-Bot group on Host B from combined sidebar while Host A stays open.
    await rightClickAvatar(hostBGroup);
    await page.getByRole("menuitem", { name: "Bot 设置", exact: true }).click();
    await expect(settings).toContainText("运行于 主机乙");
    const picker = settings.getByRole("combobox", { name: "选择要调整的 Bot", exact: true });
    await expect(picker).toHaveValue("alpha");
    await picker.selectOption("beta");
    await expect(settings.locator(".bot-name-setting strong")).toHaveText("乙机副手");
    await expect(settings.locator(".dashboard-config dd")).toHaveText("kimi");
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await expect(hostBGroup).toBeFocused();
    await expect(hostARow).toHaveAttribute("aria-current", "page");

    // Also verify grouped-by-host mode in multi-host By conversation view.
    await setListOption(page, "按主机分组", true);
    const groupedHostBRow = workspace(page)
      .getByRole("region", { name: "主机：主机乙", exact: true })
      .locator('.conversation-row[data-conversation-id="same_chat"]');
    await rightClickAvatar(groupedHostBRow);
    await page.getByRole("menuitem", { name: "Bot 设置", exact: true }).click();
    await expect(settings).toContainText("运行于 主机乙");
    await expect(settings.locator(".bot-name-setting strong")).toHaveText("乙机已改名");
    await settings.getByRole("button", { name: "关闭 Bot 设置", exact: true }).click();
    await expect(groupedHostBRow).toBeFocused();
    await expect(composer).toHaveValue("留在主机甲的草稿");

    // Normal left-click on Host B's avatar navigates cleanly to Host B's conversation.
    await groupedHostBRow.locator(".avatar").click();
    await expect(workspace(page).getByRole("heading", { name: "乙机同名对话", exact: true, level: 1 })).toBeVisible();

    expect(errors).toEqual([]);
  } finally {
    await hostB.close();
    await hostA.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("reuses the clicked Host's Bot settings permissions across multi-host owner and member roles", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "avatar-bot-settings-perms-"));
  const ownerHost = await HubServer.start({ stateDir: path.join(root, "owner"), clientDir: path.resolve("dist") });
  const memberHost = await HubServer.start({ stateDir: path.join(root, "member"), origins: [ownerHost.url] });
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  try {
    await ownerHost.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine) VALUES('alpha','拥有者助手','fixture','codex')",
    );
    const ownerChat = await ownerHost.store.createConversation("owner", ["alpha"], "拥有者对话", "owner-chat");

    await memberHost.store.db.run("INSERT INTO users(id,name,role) VALUES('guest','协作成员','member')");
    await memberHost.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine) VALUES('beta','只读主机助手','fixture','claude')",
    );
    await memberHost.store.db.run("INSERT INTO bot_grants(user_id,bot_id) VALUES('guest','beta')");
    const memberChat = await memberHost.store.createConversation("guest", ["beta"], "成员对话", "member-chat");

    await pairHost(page, ownerHost, "拥有者主机", false, "owner");
    await pairHost(page, memberHost, "成员主机", true, "guest");

    await sidebar(page).getByRole("button", { name: "按对话", exact: true }).click();
    const ownerRow = sidebar(page).locator(`[data-host-id="${hostKey(ownerHost)}"] .conversation-row[data-conversation-id="${ownerChat.id}"]`);
    const memberRow = sidebar(page).locator(`[data-host-id="${hostKey(memberHost)}"] .conversation-row[data-conversation-id="${memberChat.id}"]`);

    // Keep ownerHost conversation open while inspecting memberHost's Bot settings.
    await ownerRow.click();
    await expect(ownerRow).toHaveAttribute("aria-current", "page");

    await rightClickAvatar(memberRow);
    await page.getByRole("menuitem", { name: "Bot 设置", exact: true }).click();

    const settings = botSettingsDialog(page);
    await expect(settings).toBeVisible();
    await expect(settings).toContainText("运行于 成员主机");
    await expect(settings.locator(".bot-name-setting strong")).toHaveText("只读主机助手");
    await expect(settings).toContainText("仅拥有者可修改 Bot 设置");
    await expect(settings.getByRole("button", { name: "修改 Bot 名称", exact: true })).toBeDisabled();
    await expect(settings.getByRole("button", { name: "设置Bot 头像", exact: true })).toHaveCount(0);
    await expect(settings.getByRole("button", { name: "删除 Bot", exact: true })).toBeDisabled();

    await settings.getByRole("button", { name: "关闭 Bot 设置", exact: true }).click();
    await expect(memberRow).toBeFocused();
    await expect(ownerRow).toHaveAttribute("aria-current", "page");

    // Owner host's Bot settings still allow owner edits.
    await rightClickAvatar(ownerRow);
    await page.getByRole("menuitem", { name: "Bot 设置", exact: true }).click();
    await expect(settings).toContainText("运行于 拥有者主机");
    await expect(settings.getByText("仅拥有者可修改 Bot 设置", { exact: true })).toHaveCount(0);
    await expect(settings.getByRole("button", { name: "修改 Bot 名称", exact: true })).toBeEnabled();
    await expect(settings.getByRole("button", { name: "设置Bot 头像", exact: true })).toBeEnabled();
    await settings.getByRole("button", { name: "关闭 Bot 设置", exact: true }).click();
    await expect(ownerRow).toBeFocused();

    expect(errors).toEqual([]);
  } finally {
    await memberHost.close();
    await ownerHost.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("remote global pin/unpin during Bot settings preserves unsubmitted rename drafts and returns focus to the moved row in flat combined, folder combined, and single-host sidebars", async ({ browser }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "avatar-bot-settings-pin-move-"));
  const hostA = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const hostB = await HubServer.start({ stateDir: path.join(root, "b"), clientDir: path.resolve("dist"), origins: [hostA.url] });
  const ctx1 = await browser.newContext({ serviceWorkers: "block" });
  const ctx2 = await browser.newContext({ serviceWorkers: "block" });
  const page = await ctx1.newPage();
  const peer = await ctx2.newPage();
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  peer.on("pageerror", (err) => errors.push(err.message));
  try {
    await hostA.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine) VALUES('alpha','甲机助手','fixture','codex')",
    );
    await hostA.store.db.run(
      "INSERT INTO conversations(id,type,title,owner_id,created_at,client_action_id) VALUES('same_chat','direct','甲机同名对话','owner',2000,'same')",
    );
    await hostA.store.db.run(
      "INSERT INTO conversation_members VALUES('same_chat','user','owner',0),('same_chat','bot','alpha',0)",
    );

    await hostB.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine) VALUES('alpha','乙机助手','fixture','claude')",
    );
    await hostB.store.db.run(
      "INSERT INTO conversations(id,type,title,owner_id,created_at,client_action_id) VALUES('same_chat','direct','乙机同名对话','owner',1000,'same')",
    );
    await hostB.store.db.run(
      "INSERT INTO conversation_members VALUES('same_chat','user','owner',0),('same_chat','bot','alpha',0)",
    );

    await pairHost(page, hostA, "主机甲");
    await pairHost(page, hostB, "主机乙", true);
    await pairHost(peer, hostB, "主机乙");

    await sidebar(page).getByRole("button", { name: "按对话", exact: true }).click();
    await sidebar(peer).getByRole("button", { name: "按对话", exact: true }).click();
    await expect(sidebar(page).locator(".combined-sidebar")).toBeVisible();

    const hostARow = () =>
      sidebar(page).locator(`[data-host-id="${hostKey(hostA)}"] .conversation-row[data-conversation-id="same_chat"]`);
    const hostBRow = () =>
      sidebar(page).locator(`[data-host-id="${hostKey(hostB)}"] .conversation-row[data-conversation-id="same_chat"]`);
    const hostBPinnedRow = () =>
      sidebar(page).locator(`.global-pin-section [data-host-id="${hostKey(hostB)}"] .conversation-row[data-conversation-id="same_chat"]`);
    const peerRow = () =>
      sidebar(peer).locator(`.conversation-row[data-conversation-id="same_chat"]`);

    await hostARow().click();
    await expect(hostARow()).toHaveAttribute("aria-current", "page");
    const composer = workspace(page).getByRole("textbox", { name: "消息", exact: true });
    await composer.fill("跨设备置顶保留甲机草稿");

    const settings = botSettingsDialog(page);
    const renameBot = page.getByRole("dialog", { name: "修改 Bot 名称", exact: true });

    // 1. Flat combined multi-host sidebar: remote global pin moves B into GlobalPinSection.
    await rightClickAvatar(hostBRow());
    await page.getByRole("menuitem", { name: "Bot 设置", exact: true }).click();
    await expect(settings).toContainText("运行于 主机乙");
    await settings.getByRole("button", { name: "修改 Bot 名称", exact: true }).click();
    await renameBot.getByLabel("Bot 名称", { exact: true }).fill("未提交的乙机新名");

    await peerRow().click({ button: "right" });
    await peer.getByRole("menuitem", { name: "全局置顶", exact: true }).click();
    await expect(hostBPinnedRow()).toBeVisible();
    await expect.poll(() => renameBot.evaluate((node) => node.matches(":modal"))).toBe(true);
    await expect(renameBot.getByLabel("Bot 名称", { exact: true })).toHaveValue("未提交的乙机新名");
    expect(await hostB.store.botName("owner", "alpha")).toEqual({ name: "乙机助手" });
    expect(await hostA.store.botName("owner", "alpha")).toEqual({ name: "甲机助手" });

    await renameBot.getByRole("button", { name: "取消", exact: true }).click();
    await expect(renameBot).toHaveCount(0);
    await settings.getByRole("button", { name: "关闭 Bot 设置", exact: true }).click();
    await expect(settings).toHaveCount(0);
    await expect(hostBPinnedRow()).toBeFocused();
    await expect(hostARow()).toHaveAttribute("aria-current", "page");
    await expect(composer).toHaveValue("跨设备置顶保留甲机草稿");

    // 2. Flat combined multi-host sidebar: remote global unpin moves B back out of GlobalPinSection.
    await rightClickAvatar(hostBPinnedRow());
    await page.getByRole("menuitem", { name: "Bot 设置", exact: true }).click();
    await settings.getByRole("button", { name: "修改 Bot 名称", exact: true }).click();
    await renameBot.getByLabel("Bot 名称", { exact: true }).fill("取消置顶未提交草稿");

    await peerRow().click({ button: "right" });
    await peer.getByRole("menuitem", { name: "取消全局置顶", exact: true }).click();
    await expect(hostBPinnedRow()).toHaveCount(0);
    await expect(hostBRow()).toBeVisible();
    await expect.poll(() => renameBot.evaluate((node) => node.matches(":modal"))).toBe(true);
    await expect(renameBot.getByLabel("Bot 名称", { exact: true })).toHaveValue("取消置顶未提交草稿");

    await renameBot.getByRole("button", { name: "取消", exact: true }).click();
    await settings.getByRole("button", { name: "关闭 Bot 设置", exact: true }).click();
    await expect(hostBRow()).toBeFocused();
    await expect(hostARow()).toHaveAttribute("aria-current", "page");

    // 3. Combined multi-host sidebar WITH custom folders: remote global pin preserves draft & focuses pinned row.
    await peerRow().click({ button: "right" });
    await peer.getByRole("menuitem", { name: "移至分组", exact: true }).click();
    const moveDialog = peer.getByRole("dialog", { name: "移至分组", exact: true });
    await moveDialog.getByRole("button", { name: "新建分组", exact: true }).click();
    await moveDialog.getByLabel("分组名称").fill("乙机分组");
    await moveDialog.getByRole("button", { name: "创建并移入", exact: true }).click();
    await expect(moveDialog).toHaveCount(0);
    await expect(sidebar(page).locator(".folder-heading").filter({ hasText: "乙机分组" })).toBeVisible();

    await rightClickAvatar(hostBRow());
    await page.getByRole("menuitem", { name: "Bot 设置", exact: true }).click();
    await settings.getByRole("button", { name: "修改 Bot 名称", exact: true }).click();
    await renameBot.getByLabel("Bot 名称", { exact: true }).fill("分组内未提交草稿");

    await peerRow().click({ button: "right" });
    await peer.getByRole("menuitem", { name: "全局置顶", exact: true }).click();
    await expect(hostBPinnedRow()).toBeVisible();
    await expect.poll(() => renameBot.evaluate((node) => node.matches(":modal"))).toBe(true);
    await expect(renameBot.getByLabel("Bot 名称", { exact: true })).toHaveValue("分组内未提交草稿");

    await renameBot.getByRole("button", { name: "取消", exact: true }).click();
    await settings.getByRole("button", { name: "关闭 Bot 设置", exact: true }).click();
    await expect(hostBPinnedRow()).toBeFocused();
    await expect(hostARow()).toHaveAttribute("aria-current", "page");

    // 4. Single-host sidebar (peer on Host B with custom folder): remote unpin from Device 1 preserves draft & returns focus to moved row (never BODY).
    const peerSettings = botSettingsDialog(peer);
    const peerRename = peer.getByRole("dialog", { name: "修改 Bot 名称", exact: true });
    const peerPinned = sidebar(peer).locator(`.global-pin-section .conversation-row[data-conversation-id="same_chat"]`);
    await rightClickAvatar(peerPinned);
    await peer.getByRole("menuitem", { name: "Bot 设置", exact: true }).click();
    await peerSettings.getByRole("button", { name: "修改 Bot 名称", exact: true }).click();
    await peerRename.getByLabel("Bot 名称", { exact: true }).fill("单主机未提交草稿");

    await hostBPinnedRow().click({ button: "right" });
    await page.getByRole("menuitem", { name: "取消全局置顶", exact: true }).click();
    await expect(peerPinned).toHaveCount(0);
    await expect(peerRow()).toBeVisible();
    await expect.poll(() => peerRename.evaluate((node) => node.matches(":modal"))).toBe(true);
    await expect(peerRename.getByLabel("Bot 名称", { exact: true })).toHaveValue("单主机未提交草稿");

    await peerRename.getByRole("button", { name: "取消", exact: true }).click();
    await peerSettings.getByRole("button", { name: "关闭 Bot 设置", exact: true }).click();
    await expect(peerRow()).toBeFocused();

    expect(errors).toEqual([]);
  } finally {
    await ctx1.close();
    await ctx2.close();
    await hostB.close();
    await hostA.close();
    await rm(root, { recursive: true, force: true });
  }
});
