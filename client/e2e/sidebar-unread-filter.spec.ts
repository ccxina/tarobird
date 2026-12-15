import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HOST_PROFILE_KEY } from "../../src/hub/host-profile.js";
import { ConversationFolders } from "../../src/hub/conversation-folders.js";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { openMobileHome, setListOption } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });
const workspace = (page: Page) => page.locator(".host-workspace:not([hidden])");
const sidebar = (page: Page) => workspace(page).locator(".sidebar");

async function pair(page: Page, hub: HubServer, name: string, add = false) {
  await hub.store.db.run(
    "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })],
  );
  if (add) await clickAppAction(page, "连接另一台主机", workspace(page).getByRole("button", { name: "连接另一台主机", exact: true }));
  else await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill(name);
  await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await expect(workspace(page).locator(".connection-pill.online")).toBeAttached();
}

test("desktop sidebar Unread filter lists unread across bots, hosts, folders and retains open chat until navigating away", async ({ page }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-unread-filter-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  try {
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1),('beta','Beta Bot','fixture',1)");
    await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('gamma','Gamma Bot','fixture',1),('delta','Delta Bot','fixture',1)");

    // Seed 30+ conversations across both hosts and multiple bots.
    const aRead = [];
    for (let i = 0; i < 16; i++) {
      aRead.push(await a.store.createConversation("owner", [i % 2 === 0 ? "alpha" : "beta"], `A Read ${i + 1}`, `a_read_${i}`));
    }
    const bRead = [];
    for (let i = 0; i < 14; i++) {
      bRead.push(await b.store.createConversation("owner", [i % 2 === 0 ? "gamma" : "delta"], `B Read ${i + 1}`, `b_read_${i}`));
    }

    const unreadA = await a.store.createConversation("owner", ["alpha"], "Alpha Unread", "a_unread_1");
    const unreadB = await b.store.createConversation("owner", ["gamma"], "Gamma Unread", "b_unread_1");
    const archivedUnread = await a.store.createConversation("owner", ["beta"], "Archived Unread", "a_archived");
    await a.store.updateConversation("owner", archivedUnread.id, { archived: true });

    await new ConversationFolders(a.store.db).change("owner", { type: "create", id: "work", name: "Work", conversationId: unreadA.id, revision: 0 });
    await new ConversationFolders(b.store.db).change("owner", { type: "create", id: "ops", name: "Ops", conversationId: bRead[0]!.id, revision: 0 });

    await pair(page, a, "macmini");
    await pair(page, b, "studio-b", true);

    // Visit read conversations on both hosts so both workspaces are mounted with a read selection.
    await sidebar(page).locator(`[data-conversation-id="${bRead[0]!.id}"]`).click();
    await expect(workspace(page).getByRole("heading", { name: "B Read 1", exact: true })).toBeVisible();
    await sidebar(page).locator(`[data-conversation-id="${aRead[0]!.id}"]`).click();
    await expect(workspace(page).getByRole("heading", { name: "A Read 1", exact: true })).toBeVisible();

    // Publish unread messages: 2 on macmini, 1 on studio-b, 5 on archived (excluded).
    await a.store.publishBotMessage("alpha", { conversationId: unreadA.id, blocks: [{ type: "text", text: "Unread A-1" }] });
    await a.store.publishBotMessage("alpha", { conversationId: unreadA.id, blocks: [{ type: "text", text: "Unread A-2" }] });
    await b.store.publishBotMessage("gamma", { conversationId: unreadB.id, blocks: [{ type: "text", text: "Unread B-1" }] });
    for (let i = 0; i < 5; i++) {
      await a.store.publishBotMessage("beta", { conversationId: archivedUnread.id, blocks: [{ type: "text", text: `Archived ${i}` }] });
    }

    const filterGroup = sidebar(page).getByRole("group", { name: "筛选会话", exact: true });
    const allChip = filterGroup.getByRole("button", { name: "全部", exact: true });
    const unreadChip = filterGroup.getByRole("button", { name: /^未读/ });

    // Total equals title and excludes archived unread.
    await expect(page).toHaveTitle("(3) TaroBird", { timeout: 20_000 });
    await expect(unreadChip.locator(".sidebar-unread-total")).toHaveText("3");
    await expect(allChip).toHaveAttribute("aria-pressed", "true");

    // Fold Alpha Bot before filtering to confirm Unread auto-expands matching Bots.
    await sidebar(page).locator('.bot-tree[data-bot-id="alpha"] .bot-tree-toggle').click();
    await expect(sidebar(page).locator('.bot-tree[data-bot-id="alpha"]')).toHaveAttribute("data-collapsed", "true");

    // Activate Unread filter via keyboard.
    await unreadChip.focus();
    await page.keyboard.press("Enter");
    await expect(unreadChip).toHaveAttribute("aria-pressed", "true");

    // Only Alpha Bot (1 unread row) and Gamma Bot (1 unread row) appear; Beta/Delta & read rows vanish.
    await expect(sidebar(page).locator(".bot-tree")).toHaveCount(2);
    await expect(sidebar(page).locator(".conversation-row")).toHaveCount(2);
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadA.id}"]`)).toBeVisible();
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadB.id}"]`)).toBeVisible();
    await expect(sidebar(page).locator(`[data-conversation-id="${archivedUnread.id}"]`)).toHaveCount(0);

    // Switch to By chat (folders) layout: only folders/sections with unread rows appear.
    await sidebar(page).getByRole("button", { name: "按对话", exact: true }).click();
    await expect(sidebar(page).locator(".conversation-row")).toHaveCount(2);
    await expect(sidebar(page).locator('.conversation-folder[data-folder-id="work"]')).toBeVisible();
    await expect(sidebar(page).locator('.conversation-folder[data-folder-id="ops"]')).toHaveCount(0);

    // Switch to group-by-host: only hosts with unread rows appear.
    await setListOption(page, "按主机分组", true);
    await expect(sidebar(page).locator(".host-directory-section")).toHaveCount(2);
    await setListOption(page, "按主机分组", false);

    // Narrowest desktop sidebar (200px) fits filter chips without overflow.
    const separator = workspace(page).getByRole("separator", { name: "调整侧栏宽度" });
    await separator.focus();
    await page.keyboard.press("Home");
    expect(await sidebar(page).locator(".sidebar-unread-filter").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await separator.dblclick();

    // Open Gamma Unread (on previously visited studio-b): it marks read, total drops from 3 to 2, row stays visible while open!
    await sidebar(page).locator(`[data-conversation-id="${unreadB.id}"]`).click();
    await expect(workspace(page).getByRole("heading", { name: "Gamma Unread", exact: true })).toBeVisible();
    await expect(page).toHaveTitle("(2) TaroBird", { timeout: 20_000 });
    await expect(unreadChip.locator(".sidebar-unread-total")).toHaveText("2");
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadB.id}"]`)).toBeVisible();
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadB.id}"]`)).toHaveAttribute("aria-current", "page");
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadB.id}"] .unread-badge`)).toHaveCount(0);

    // Re-clicking the open retained row or active Unread chip keeps it visible.
    await sidebar(page).locator(`[data-conversation-id="${unreadB.id}"]`).click();
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadB.id}"]`)).toBeVisible();
    await unreadChip.click();
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadB.id}"]`)).toBeVisible();

    // Navigate to Alpha Unread (on macmini): Gamma Unread leaves the list; Alpha Unread marks read, total drops to 0!
    await sidebar(page).locator(`[data-conversation-id="${unreadA.id}"]`).click();
    await expect(workspace(page).getByRole("heading", { name: "Alpha Unread", exact: true })).toBeVisible();
    await expect(page).toHaveTitle("TaroBird", { timeout: 20_000 });
    await expect(unreadChip.locator(".sidebar-unread-total")).toHaveCount(0);
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadB.id}"]`)).toHaveCount(0);
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadA.id}"]`)).toBeVisible();

    // Toggle back to All and back to Unread: Alpha Unread is now read, so empty state shows.
    await allChip.click();
    await expect(allChip).toHaveAttribute("aria-pressed", "true");
    await expect(sidebar(page).locator(".conversation-row")).toHaveCount(32);
    await unreadChip.click();
    await expect(sidebar(page).locator(".conversation-row")).toHaveCount(0);
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveText("没有未读会话");

    // Phone layout keeps mobile filter bar and hides desktop filter bar.
    await page.setViewportSize({ width: 390, height: 844 });
    await openMobileHome(page);
    await expect(workspace(page).locator(".mobile-home .mh-filters")).toBeVisible();
    await expect(sidebar(page).locator(".sidebar-unread-filter")).toBeHidden();
  } finally {
    await page.close();
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("single-host By Bot Unread view does not render empty state below globally pinned unread conversations", async ({ page }) => {
  test.setTimeout(90_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-unread-global-pin-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    const readChat = await hub.store.createConversation("owner", ["alpha"], "Alpha Read", "a_read");
    const pinnedChat = await hub.store.createConversation("owner", ["alpha"], "Pinned Unread", "a_pinned");

    await pair(page, hub, "macmini");
    await sidebar(page).locator(`[data-conversation-id="${readChat.id}"]`).click();
    await expect(workspace(page).getByRole("heading", { name: "Alpha Read", exact: true })).toBeVisible();

    // Globally pin the second conversation via its context menu.
    await sidebar(page).locator(`[data-conversation-id="${pinnedChat.id}"]`).click({ button: "right" });
    await page.getByRole("menu", { name: "对话操作", exact: true }).getByRole("menuitem", { name: "全局置顶", exact: true }).click();
    const globalRegion = sidebar(page).getByRole("region", { name: "已全局置顶", exact: true });
    await expect(globalRegion.locator(`[data-conversation-id="${pinnedChat.id}"]`)).toBeVisible();

    await hub.store.publishBotMessage("alpha", { conversationId: pinnedChat.id, blocks: [{ type: "text", text: "Pinned ping" }] });
    await expect(page).toHaveTitle("(1) TaroBird", { timeout: 20_000 });

    const filterGroup = sidebar(page).getByRole("group", { name: "筛选会话", exact: true });
    const allChip = filterGroup.getByRole("button", { name: "全部", exact: true });
    const unreadChip = filterGroup.getByRole("button", { name: /^未读/ });
    await expect(unreadChip.locator(".sidebar-unread-total")).toHaveText("1");

    // Default By Bot layout: globally pinned unread row renders with no empty-sidebar state beneath it.
    await unreadChip.click();
    await expect(unreadChip).toHaveAttribute("aria-pressed", "true");
    await expect(globalRegion.locator(`[data-conversation-id="${pinnedChat.id}"]`)).toBeVisible();
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveCount(0);
    await expect(sidebar(page).locator(".host-directory-section")).toHaveCount(0);

    // By chat layout also shows the global pin without an empty state.
    await sidebar(page).getByRole("button", { name: "按对话", exact: true }).click();
    await expect(globalRegion.locator(`[data-conversation-id="${pinnedChat.id}"]`)).toBeVisible();
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveCount(0);

    // Opening the pinned unread chat in By Bot layout marks it read and retains it cleanly.
    await sidebar(page).getByRole("button", { name: "按 Bot", exact: true }).click();
    await globalRegion.locator(`[data-conversation-id="${pinnedChat.id}"]`).click();
    await expect(workspace(page).getByRole("heading", { name: "Pinned Unread", exact: true })).toBeVisible();
    await expect(page).toHaveTitle("TaroBird", { timeout: 20_000 });
    await expect(globalRegion.locator(`[data-conversation-id="${pinnedChat.id}"]`)).toBeVisible();
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveCount(0);

    // Re-clicking the retained pinned row or active Unread chip keeps it visible without an empty state.
    await globalRegion.locator(`[data-conversation-id="${pinnedChat.id}"]`).click();
    await unreadChip.click();
    await expect(globalRegion.locator(`[data-conversation-id="${pinnedChat.id}"]`)).toBeVisible();
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveCount(0);

    // Toggling All -> Unread once read shows the single empty state.
    await allChip.click();
    await unreadChip.click();
    await expect(globalRegion).toHaveCount(0);
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveCount(1);
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveText("没有未读会话");
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Unread filter keeps the empty host scope, preserves retained chat on re-click/Bot header, and clears it when switching hosts", async ({ page }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-unread-host-switch-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  try {
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    const readA = await a.store.createConversation("owner", ["alpha"], "Alpha Read", "a_read");
    const unreadA = await a.store.createConversation("owner", ["alpha"], "Alpha Unread", "a_unread");

    await pair(page, a, "macmini");
    await pair(page, b, "studio-empty", true);

    await sidebar(page).locator(`[data-conversation-id="${readA.id}"]`).click();
    await expect(workspace(page).getByRole("heading", { name: "Alpha Read", exact: true })).toBeVisible();

    await a.store.publishBotMessage("alpha", { conversationId: unreadA.id, blocks: [{ type: "text", text: "Unread 1" }] });
    await a.store.publishBotMessage("alpha", { conversationId: unreadA.id, blocks: [{ type: "text", text: "Unread 2" }] });

    const filterGroup = sidebar(page).getByRole("group", { name: "筛选会话", exact: true });
    const unreadChip = filterGroup.getByRole("button", { name: /^未读/ });
    const hostSelect = sidebar(page).getByLabel("筛选运行主机", { exact: true });

    await expect(page).toHaveTitle("(2) TaroBird", { timeout: 20_000 });
    await expect(unreadChip.locator(".sidebar-unread-total")).toHaveText("2");

    await hostSelect.selectOption({ label: "studio-empty" });
    const emptyHost = await hostSelect.inputValue();
    await expect(workspace(page).getByRole("heading", { name: "欢迎回来", exact: true })).toBeVisible();
    await expect(unreadChip.locator(".sidebar-unread-total")).toHaveCount(0);

    await unreadChip.click();
    await expect(unreadChip).toHaveAttribute("aria-pressed", "true");
    await expect(hostSelect).toHaveValue(emptyHost);
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadA.id}"]`)).toHaveCount(0);
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveText("没有未读会话");
    await expect(page).toHaveTitle("(2) TaroBird");

    await hostSelect.selectOption("");
    await expect(unreadChip.locator(".sidebar-unread-total")).toHaveText("2");
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadA.id}"]`)).toBeVisible();
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveCount(0);

    // Open Alpha Unread in By Bot layout -> marks read and stays retained.
    await sidebar(page).locator(`[data-conversation-id="${unreadA.id}"]`).click();
    await expect(workspace(page).getByRole("heading", { name: "Alpha Unread", exact: true })).toBeVisible();
    await expect(page).toHaveTitle("TaroBird", { timeout: 20_000 });
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadA.id}"]`)).toBeVisible();
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadA.id}"] .unread-badge`)).toHaveCount(0);

    // Re-clicking the open row, its Bot header, or the active Unread chip keeps it visible.
    await sidebar(page).locator(`[data-conversation-id="${unreadA.id}"]`).click();
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadA.id}"]`)).toBeVisible();
    await sidebar(page).locator('.bot-tree[data-bot-id="alpha"] .bot-identity').click();
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadA.id}"]`)).toBeVisible();
    await unreadChip.click();
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadA.id}"]`)).toBeVisible();

    // Switching to the host with 0 conversations clears retainedOpen so stale read rows do not linger.
    await hostSelect.selectOption({ label: "studio-empty" });
    await expect(workspace(page).getByRole("heading", { name: "欢迎回来", exact: true })).toBeVisible();
    await hostSelect.selectOption("");
    await expect(workspace(page).getByRole("heading", { name: "欢迎回来", exact: true })).toBeVisible();
    await expect(sidebar(page).locator(`[data-conversation-id="${unreadA.id}"]`)).toHaveCount(0);
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveText("没有未读会话");
  } finally {
    await page.close();
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("several Hosts: the filters are 全部 / 未读 / 待处理 / 工作中, and the Host menu narrows the list (本主机 removed)", async ({ page }) => {
  // 本主机 was removed (owner, 2026-12-05: 「本主机没什么用，最上面可以选主机的」).
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-current-host-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  try {
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('gamma','Gamma Bot','fixture',1)");
    const readA = await a.store.createConversation("owner", ["alpha"], "Alpha Read", "a_read");
    const unreadA = await a.store.createConversation("owner", ["alpha"], "Alpha Unread", "a_unread");
    const readB = await b.store.createConversation("owner", ["gamma"], "Gamma Read", "b_read");
    const unreadB = await b.store.createConversation("owner", ["gamma"], "Gamma Unread", "b_unread");
    const row = (id: string) => sidebar(page).locator(`[data-conversation-id="${id}"]`);
    const filterGroup = sidebar(page).getByRole("group", { name: "筛选会话", exact: true });
    const allChip = filterGroup.getByRole("button", { name: "全部", exact: true });
    const unreadChip = filterGroup.getByRole("button", { name: /^未读/ });
    const hostSelect = sidebar(page).getByLabel("筛选运行主机", { exact: true });

    await pair(page, a, "macmini");
    await pair(page, b, "studio-b", true);
    // Keep the last open conversation on each Host separate from the unread fixtures.
    await row(readB.id).click();
    await expect(workspace(page).getByRole("heading", { name: "Gamma Read", exact: true })).toBeVisible();
    await row(readA.id).click();
    await expect(workspace(page).getByRole("heading", { name: "Alpha Read", exact: true })).toBeVisible();
    await a.store.publishBotMessage("alpha", { conversationId: unreadA.id, blocks: [{ type: "text", text: "Unread A" }] });
    for (const text of ["Unread B-1", "Unread B-2"]) await b.store.publishBotMessage("gamma", { conversationId: unreadB.id, blocks: [{ type: "text", text }] });
    await expect(page).toHaveTitle("(3) TaroBird", { timeout: 20_000 });
    await expect(sidebar(page).getByRole("button", { name: "本主机", exact: true })).toHaveCount(0);
    expect(await filterGroup.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);

    await hostSelect.selectOption({ label: "studio-b" });
    const studioId = await hostSelect.inputValue();
    await expect(allChip).toHaveAttribute("aria-pressed", "true");
    await expect(row(readB.id)).toBeVisible(); await expect(row(unreadB.id)).toBeVisible();
    await expect(row(readA.id)).toHaveCount(0); await expect(row(unreadA.id)).toHaveCount(0);

    await unreadChip.click();
    await expect(unreadChip).toHaveAttribute("aria-pressed", "true");
    await expect(hostSelect).toHaveValue(studioId);
    await expect(row(unreadB.id)).toBeVisible(); await expect(row(unreadA.id)).toHaveCount(0);
    await expect(unreadChip.locator(".sidebar-unread-total")).toHaveText("2");
    await expect(page).toHaveTitle("(3) TaroBird");

    await allChip.click();
    await expect(hostSelect).toHaveValue(studioId);
    await expect(row(readB.id)).toBeVisible(); await expect(row(readA.id)).toHaveCount(0);
    await unreadChip.click();
    await hostSelect.selectOption("");
    await expect(unreadChip.locator(".sidebar-unread-total")).toHaveText("3");
    await expect(row(unreadA.id)).toBeVisible(); await expect(row(unreadB.id)).toBeVisible();
    await allChip.click();
    await expect(row(readA.id)).toBeVisible(); await expect(row(readB.id)).toBeVisible();
  } finally {
    await page.close();
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("desktop 待处理 filter lists chats where a Bot waits for an answer or command approval", async ({ page }) => {
  test.setTimeout(90_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-pending-filter-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1),('beta','Beta Bot','fixture',1)");
    const quiet = await hub.store.createConversation("owner", ["alpha"], "Quiet Chat", "p_quiet");
    const asking = await hub.store.createConversation("owner", ["alpha"], "Needs Answer", "p_ask");
    const approving = await hub.store.createConversation("owner", ["beta"], "Needs Approval", "p_approve");

    await pair(page, hub, "macmini");
    await sidebar(page).locator(`[data-conversation-id="${quiet.id}"]`).click();
    await expect(workspace(page).getByRole("heading", { name: "Quiet Chat", exact: true })).toBeVisible();

    const filterGroup = sidebar(page).getByRole("group", { name: "筛选会话", exact: true });
    const allChip = filterGroup.getByRole("button", { name: "全部", exact: true });
    const unreadChip = filterGroup.getByRole("button", { name: /^未读/ });
    const pendingChip = filterGroup.getByRole("button", { name: /^待处理/ });
    const workingChip = filterGroup.getByRole("button", { name: /^工作中/ });
    // Nothing waiting yet: no count, and the filter has its own empty state.
    await expect(pendingChip.locator(".sidebar-pending-total")).toHaveCount(0);
    await pendingChip.click();
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveText("暂无待处理请求");
    await allChip.click();

    await hub.store.publishBotMessage("alpha", { conversationId: asking.id, blocks: [{ type: "card", title: "需要选择", elements: [{ type: "button", text: "提交", actionId: "askq_submit", value: { cctb_lark: "ask_user_question", action: "form_submit", requestId: "question" } }] }] });
    const approvalMsg = await hub.store.publishBotMessage("beta", { conversationId: approving.id, blocks: [{ type: "card", title: "需要批准", elements: [{ type: "button", text: "允许此次", actionId: "approve", value: { cctb_lark: "approval", decision: "allow_once", requestId: "approval" } }] }] });

    // Both the question and command approval count in 待处理 and remain visible in 工作中 too.
    await expect(pendingChip.locator(".sidebar-pending-total")).toHaveText("2", { timeout: 20_000 });
    await expect(workingChip.locator(".sidebar-working-total")).toHaveText("2");
    await expect(pendingChip).toHaveAttribute("aria-pressed", "false");

    await pendingChip.click();
    await expect(pendingChip).toHaveAttribute("aria-pressed", "true");
    await expect(allChip).toHaveAttribute("aria-pressed", "false");
    await expect(unreadChip).toHaveAttribute("aria-pressed", "false");
    await expect(sidebar(page).locator(`[data-conversation-id="${asking.id}"]`)).toBeVisible();
    await expect(sidebar(page).locator(`[data-conversation-id="${approving.id}"]`)).toBeVisible();
    await expect(sidebar(page).locator(`[data-conversation-id="${quiet.id}"]`)).toHaveCount(0);

    // The By chat layout filters the same way.
    await sidebar(page).getByRole("button", { name: "按对话", exact: true }).click();
    await expect(sidebar(page).locator(`[data-conversation-id="${asking.id}"]`)).toBeVisible();
    await expect(sidebar(page).locator(`[data-conversation-id="${approving.id}"]`)).toBeVisible();
    await sidebar(page).getByRole("button", { name: "按 Bot", exact: true }).click();

    // Resolving the approval removes it from 待处理 and 工作中 while keeping the unanswered question.
    await hub.store.publishBotMessage("beta", { id: approvalMsg.id, conversationId: approving.id, blocks: [{ type: "card", title: "已批准", elements: [{ type: "markdown", text: "已处理" }] }] });
    await expect(pendingChip.locator(".sidebar-pending-total")).toHaveText("1", { timeout: 20_000 });
    await expect(workingChip.locator(".sidebar-working-total")).toHaveText("1");
    await expect(sidebar(page).locator(`[data-conversation-id="${asking.id}"]`)).toBeVisible();
    await expect(sidebar(page).locator(`[data-conversation-id="${approving.id}"]`)).toHaveCount(0);

    // Two separate requests in one conversation still count while its Bot is hidden.
    await hub.store.publishBotMessage("alpha", { conversationId: asking.id, blocks: [{ type: "card", title: "另一项批准", elements: [{ type: "button", text: "允许此次", actionId: "approve", value: { cctb_lark: "approval", decision: "allow_once", requestId: "second-approval" } }] }] });
    await expect(pendingChip.locator(".sidebar-pending-total")).toHaveText("2");
    await hub.store.botStatus("alpha", { online: 0 });
    await (hub as unknown as { broadcastBotStatus(id: string): Promise<void> }).broadcastBotStatus("alpha");
    await expect(sidebar(page).locator(`[data-conversation-id="${asking.id}"]`)).toHaveCount(0);
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveText("未连接的 Bot 已隐藏，勾选「显示未连接 Bot」即可查看。");
    await expect(pendingChip.locator(".sidebar-pending-total")).toHaveText("2");
    await expect(workspace(page).getByRole("heading", { name: quiet.title, exact: true })).toBeVisible();
    await setListOption(page, "显示未连接 Bot", true);
    await expect(sidebar(page).locator(`[data-conversation-id="${asking.id}"]`)).toBeVisible();
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveCount(0);
    await expect(pendingChip.locator(".sidebar-pending-total")).toHaveText("2");

    // 未读 still lists unread chats, including the resolved approval chat; 全部 shows everything again.
    await unreadChip.click();
    await expect(unreadChip).toHaveAttribute("aria-pressed", "true");
    await expect(sidebar(page).locator(`[data-conversation-id="${approving.id}"]`)).toBeVisible();
    await allChip.click();
    await expect(sidebar(page).locator(`[data-conversation-id="${quiet.id}"]`)).toBeVisible();
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("desktop 工作中 filter tracks per-conversation working turns live across both layouts, multi-host, narrow sidebar, and matches Conversation Overview", async ({ page }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-working-filter-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  try {
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1),('beta','Beta Bot','fixture',1),('offline_bot','Offline Bot','fixture',0)");
    await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('gamma','Gamma Bot','fixture',1)");

    const alphaActive = await a.store.createConversation("owner", ["alpha"], "Alpha Active", "w_alpha_active");
    const alphaIdle = await a.store.createConversation("owner", ["alpha"], "Alpha Idle", "w_alpha_idle");
    const betaApprove = await a.store.createConversation("owner", ["beta"], "Beta Approval", "w_beta_approve");
    const offlineChat = await a.store.createConversation("owner", ["offline_bot"], "Offline Stale", "w_offline");
    const workGroup = await a.store.createConversation("owner", ["alpha"], "Work Group", "w_group", { type: "group" });
    const topicOne = await a.store.createConversation("owner", ["alpha"], "Topic One", "w_topic_1", { type: "group", parentId: workGroup.id });
    const topicTwo = await a.store.createConversation("owner", ["alpha"], "Topic Two", "w_topic_2", { type: "group", parentId: workGroup.id });
    const gammaRemote = await b.store.createConversation("owner", ["gamma"], "Gamma Remote", "w_gamma_remote");
    const gammaIdle = await b.store.createConversation("owner", ["gamma"], "Gamma Idle", "w_gamma_idle");

    await new ConversationFolders(a.store.db).change("owner", { type: "create", id: "work", name: "Work", conversationId: alphaActive.id, revision: 0 });
    await new ConversationFolders(a.store.db).change("owner", { type: "create", id: "quiet", name: "Quiet", conversationId: alphaIdle.id, revision: 1 });

    // Stale streaming message on a disconnected Bot: hidden in Overview and Working until 显示未连接 Bot is enabled.
    await a.store.publishBotMessage("offline_bot", { conversationId: offlineChat.id, blocks: [{ type: "text", text: "Stale run" }], status: "streaming" });

    await pair(page, a, "macmini");
    await pair(page, b, "studio-b", true);

    const row = (id: string) => sidebar(page).locator(`[data-conversation-id="${id}"]`);
    const filterGroup = sidebar(page).getByRole("group", { name: "筛选会话", exact: true });
    const allChip = filterGroup.getByRole("button", { name: "全部", exact: true });
    const pendingChip = filterGroup.getByRole("button", { name: /^待处理/ });
    const workingChip = filterGroup.getByRole("button", { name: /^工作中/ });
    const hostSelect = sidebar(page).getByLabel("筛选运行主机", { exact: true });
    const views = sidebar(page).getByRole("group", { name: "列表排列方式", exact: true });

    // Open Alpha Active while idle so we prove a currently-open chat enters and exits 工作中 live without refreshing.
    await row(alphaActive.id).click();
    await expect(workspace(page).getByRole("heading", { name: "Alpha Active", exact: true })).toBeVisible();

    // Globally pin both topics of Work Group while in 全部 so we can verify dual pinned working topics match the badge count.
    for (const topicId of [topicOne.id, topicTwo.id]) {
      await row(topicId).click({ button: "right" });
      await page.getByRole("menu", { name: "对话操作", exact: true }).getByRole("menuitem", { name: "全局置顶", exact: true }).click();
    }
    await expect(sidebar(page).locator(".global-pin-section .conversation-row")).toHaveCount(2);

    // 1. Zero-working state matches Conversation Overview (offline bot excluded by default).
    await expect(workingChip.locator(".sidebar-working-total")).toHaveCount(0);
    await workingChip.click();
    await expect(workingChip).toHaveAttribute("aria-pressed", "true");
    await expect(sidebar(page).locator(".conversation-row")).toHaveCount(0);
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveText("没有工作中的对话");

    // Cross-check Conversation Overview has 0 working groups too.
    await views.getByRole("button", { name: "全览", exact: true }).click();
    await expect(sidebar(page).locator('.overview-group[data-group="working"]')).toHaveCount(0);
    await views.getByRole("button", { name: "按 Bot", exact: true }).click();
    await expect(workingChip).toHaveAttribute("aria-pressed", "true");

    // 2. Start turn in Alpha Active -> automatically enters 工作中; Alpha Idle (same Bot) does NOT leak in!
    const alphaRun = await a.store.publishBotMessage("alpha", { conversationId: alphaActive.id, blocks: [{ type: "text", text: "Running step 1…" }], status: "streaming" });
    await expect(workingChip.locator(".sidebar-working-total")).toHaveText("1", { timeout: 20_000 });
    await expect(row(alphaActive.id)).toBeVisible();
    await expect(row(alphaIdle.id)).toHaveCount(0);
    await expect(row(offlineChat.id)).toHaveCount(0);
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveCount(0);

    // 3. Pause Alpha Active for a question -> remains in 工作中 AND is accessible through 待处理.
    const questionMsg = await a.store.publishBotMessage("alpha", {
      conversationId: alphaActive.id,
      blocks: [{ type: "card", title: "需要确认", elements: [{ type: "button", text: "提交", actionId: "askq_submit", value: { cctb_lark: "ask_user_question", action: "form_submit", requestId: "q_384" } }] }],
    });
    await expect(pendingChip.locator(".sidebar-pending-total")).toHaveText("1", { timeout: 20_000 });
    await expect(workingChip.locator(".sidebar-working-total")).toHaveText("1");
    await expect(row(alphaActive.id)).toBeVisible();
    await expect(row(alphaIdle.id)).toHaveCount(0);

    await pendingChip.click();
    await expect(row(alphaActive.id)).toBeVisible();
    await expect(row(alphaIdle.id)).toHaveCount(0);
    await workingChip.click();
    await expect(row(alphaActive.id)).toBeVisible();

    // 4. Resume Alpha Active after answering (question resolved, turn still streaming) -> stays in 工作中, leaves 待处理.
    await a.store.publishBotMessage("alpha", {
      id: questionMsg.id,
      conversationId: alphaActive.id,
      blocks: [{ type: "card", title: "已提交", elements: [{ type: "markdown", text: "已回答" }] }],
    });
    await expect(pendingChip.locator(".sidebar-pending-total")).toHaveCount(0, { timeout: 20_000 });
    await expect(workingChip.locator(".sidebar-working-total")).toHaveText("1");
    await expect(row(alphaActive.id)).toBeVisible();

    await hostSelect.selectOption({ label: "studio-b" });
    const studioId = await hostSelect.inputValue();
    await workingChip.click();
    await expect(hostSelect).toHaveValue(studioId);
    await expect(workingChip.locator(".sidebar-working-total")).toHaveCount(0);
    await expect(row(alphaActive.id)).toHaveCount(0);
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveText("没有工作中的对话");
    await hostSelect.selectOption({ label: "macmini" });
    await hostSelect.selectOption("");
    await expect(row(alphaActive.id)).toBeVisible();

    // 5. Add a paused approval on Beta (macmini) and an active turn on Gamma (studio-b) -> multi-host 工作中 shows all 3.
    const approvalMsg = await a.store.publishBotMessage("beta", {
      conversationId: betaApprove.id,
      blocks: [{ type: "card", title: "命令审批", elements: [{ type: "button", text: "允许此次", actionId: "approve", value: { cctb_lark: "approval", decision: "allow_once", requestId: "a_384" } }] }],
    });
    const gammaRun = await b.store.publishBotMessage("gamma", { conversationId: gammaRemote.id, blocks: [{ type: "text", text: "Remote running…" }], status: "streaming" });
    await expect(workingChip.locator(".sidebar-working-total")).toHaveText("3", { timeout: 20_000 });
    await expect(row(alphaActive.id)).toBeVisible();
    await expect(row(betaApprove.id)).toBeVisible();
    await expect(row(gammaRemote.id)).toBeVisible();
    await expect(row(alphaIdle.id)).toHaveCount(0);
    await expect(row(gammaIdle.id)).toHaveCount(0);

    // Cross-check Conversation Overview lists the exact same 3 working conversations across both hosts.
    await views.getByRole("button", { name: "全览", exact: true }).click();
    await expect(sidebar(page).locator('.overview-group[data-group="working"] .overview-tile')).toHaveCount(3);
    await expect(sidebar(page).getByRole("group", { name: "macmini · 工作中", exact: true }).locator(`[data-conversation-id="${alphaActive.id}"]`)).toBeVisible();
    await expect(sidebar(page).getByRole("group", { name: "macmini · 工作中", exact: true }).locator(`[data-conversation-id="${betaApprove.id}"]`)).toBeVisible();
    await expect(sidebar(page).getByRole("group", { name: "studio-b · 工作中", exact: true }).locator(`[data-conversation-id="${gammaRemote.id}"]`)).toBeVisible();

    // Verify By chat layout (folders), group-by-host, host filter, and narrowest sidebar (200px).
    await views.getByRole("button", { name: "按对话", exact: true }).click();
    await expect(workingChip).toHaveAttribute("aria-pressed", "true");
    await expect(sidebar(page).locator(".conversation-row")).toHaveCount(3);
    await expect(sidebar(page).locator('.conversation-folder[data-folder-id="work"]')).toBeVisible();
    await expect(sidebar(page).locator('.conversation-folder[data-folder-id="quiet"]')).toHaveCount(0);

    await setListOption(page, "按主机分组", true);
    await expect(sidebar(page).locator(".host-directory-section")).toHaveCount(2);
    await setListOption(page, "按主机分组", false);

    // Toggling 显示未连接 Bot brings the disconnected Bot's working chat into Working & Overview alike.
    await setListOption(page, "显示未连接 Bot", true);
    await expect(workingChip.locator(".sidebar-working-total")).toHaveText("4");
    await expect(row(offlineChat.id)).toBeVisible();
    await setListOption(page, "显示未连接 Bot", false);
    await expect(workingChip.locator(".sidebar-working-total")).toHaveText("3");
    await expect(row(offlineChat.id)).toHaveCount(0);

    // Narrowest desktop sidebar (200px): the filters stay on one line and those that do not fit
    // fold into 「···」 (owner, 2026-12-04), so nothing overflows, overlaps or becomes unreachable.
    const separator = workspace(page).getByRole("separator", { name: "调整侧栏宽度" });
    await separator.focus();
    await page.keyboard.press("Home");
    const measureFilterRow = () => filterGroup.evaluate((group) => {
      const container = group.getBoundingClientRect();
      const rects = [...group.querySelectorAll<HTMLButtonElement>(".sidebar-filter-chip")].map((btn) => ({
        rect: btn.getBoundingClientRect(),
        fitsSelf: btn.scrollWidth <= btn.clientWidth + 1,
      }));
      let overlaps = false;
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i]!.rect, b = rects[j]!.rect;
          if (a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1) overlaps = true;
        }
      }
      return {
        oneLine: new Set(rects.map(({ rect }) => Math.round(rect.top))).size === 1,
        hasMore: !!group.querySelector(".sidebar-filter-more"),
        noHorizontalOverflow: group.scrollWidth <= group.clientWidth + 1,
        allWithinContainer: rects.every(({ rect, fitsSelf }) => fitsSelf && rect.left >= container.left - 1 && rect.right <= container.right + 1),
        overlaps,
      };
    });
    // ResizeObserver folds the chips after the sidebar width changes.
    await expect.poll(measureFilterRow).toMatchObject({ oneLine: true, noHorizontalOverflow: true, allWithinContainer: true, overlaps: false });
    const { hasMore } = await measureFilterRow();
    const labels = (nodes: Element[]) => nodes.map(node => node.querySelector("span")?.textContent ?? "");
    const shownFilters = await filterGroup.locator(".sidebar-filter-chip:not(.sidebar-filter-more)").evaluateAll(labels);
    let foldedFilters: string[] = [];
    if (hasMore) {
      const more = filterGroup.locator(".sidebar-filter-more");
      await expect(more).not.toHaveAttribute("aria-haspopup");
      await more.click();
      await expect(more).toHaveAttribute("aria-expanded", "true");
      const moreMenu = page.getByRole("group", { name: "更多筛选", exact: true });
      await expect(moreMenu).toBeVisible();
      foldedFilters = await moreMenu.getByRole("button").evaluateAll(labels);
      await page.keyboard.press("Escape");
      await expect(moreMenu).toBeHidden();
    }
    expect([...shownFilters, ...foldedFilters]).toEqual(["全部", "未读", "待处理", "工作中"]);
    // Widen the sidebar so the filters below are separate chips again.
    await separator.focus();
    await page.keyboard.press("End");

    // Repeated Working and Pending choices use the explicitly selected Host.
    await hostSelect.selectOption({ label: "studio-b" });
    await expect(row(gammaRemote.id)).toBeVisible();
    await expect(row(alphaActive.id)).toHaveCount(0);
    await workingChip.click();
    await expect(workingChip).toHaveAttribute("aria-pressed", "true");
    await expect(hostSelect).toHaveValue(studioId);
    await expect(workingChip.locator(".sidebar-working-total")).toHaveText("1");
    await expect(row(alphaActive.id)).toHaveCount(0);
    await expect(row(gammaRemote.id)).toBeVisible();

    await pendingChip.click();
    await expect(hostSelect).toHaveValue(studioId);
    await expect(pendingChip.locator(".sidebar-pending-total")).toHaveCount(0);
    await expect(row(betaApprove.id)).toHaveCount(0);
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveText("暂无待处理请求");
    await hostSelect.selectOption({ label: "macmini" });
    await expect(row(betaApprove.id)).toBeVisible();
    await expect(pendingChip.locator(".sidebar-pending-total")).toHaveText("1");

    await hostSelect.selectOption("");
    await workingChip.click();
    await expect(hostSelect).toHaveValue("");
    await expect(row(alphaActive.id)).toBeVisible();
    await expect(row(gammaRemote.id)).toBeVisible();

    // Return to By Bot and select Alpha Active so it is open when its turn finishes.
    await views.getByRole("button", { name: "按 Bot", exact: true }).click();
    await row(alphaActive.id).click();
    await expect(workspace(page).getByRole("heading", { name: "Alpha Active", exact: true })).toBeVisible();

    // 6. Dual globally pinned working topics of the same group render 2 top-level pinned rows and add 2 to the 工作中 badge.
    const topicRunOne = await a.store.publishBotMessage("alpha", { conversationId: topicOne.id, blocks: [{ type: "text", text: "Topic 1 running…" }], status: "streaming" });
    const topicRunTwo = await a.store.publishBotMessage("alpha", { conversationId: topicTwo.id, blocks: [{ type: "text", text: "Topic 2 running…" }], status: "streaming" });
    await expect(workingChip.locator(".sidebar-working-total")).toHaveText("5", { timeout: 20_000 });
    await expect(sidebar(page).locator(".global-pin-section .conversation-row")).toHaveCount(2);
    await expect(row(topicOne.id)).toBeVisible();
    await expect(row(topicTwo.id)).toBeVisible();
    await views.getByRole("button", { name: "按对话", exact: true }).click();
    await expect(sidebar(page).locator(".conversation-row")).toHaveCount(5);
    await views.getByRole("button", { name: "按 Bot", exact: true }).click();

    // 7. Complete all turns -> all 5 exit 工作中 automatically (including the currently open Alpha Active!), returning to zero-working state.
    await a.store.publishBotMessage("alpha", { id: alphaRun.id, conversationId: alphaActive.id, blocks: [{ type: "text", text: "All done." }] });
    await expect(workingChip.locator(".sidebar-working-total")).toHaveText("4", { timeout: 20_000 });
    await expect(row(alphaActive.id)).toHaveCount(0);

    await a.store.publishBotMessage("alpha", { id: topicRunOne.id, conversationId: topicOne.id, blocks: [{ type: "text", text: "Topic 1 done." }] });
    await a.store.publishBotMessage("alpha", { id: topicRunTwo.id, conversationId: topicTwo.id, blocks: [{ type: "text", text: "Topic 2 done." }] });
    await a.store.publishBotMessage("beta", { id: approvalMsg.id, conversationId: betaApprove.id, blocks: [{ type: "card", title: "已批准", elements: [{ type: "markdown", text: "已完成" }] }] });
    await b.store.publishBotMessage("gamma", { id: gammaRun.id, conversationId: gammaRemote.id, blocks: [{ type: "text", text: "Remote complete." }] });
    await expect(workingChip.locator(".sidebar-working-total")).toHaveCount(0, { timeout: 20_000 });
    await expect(sidebar(page).locator(".conversation-row")).toHaveCount(0);
    await expect(sidebar(page).locator(".empty-sidebar")).toHaveText("没有工作中的对话");

    // Conversation Overview also reports 0 working.
    await views.getByRole("button", { name: "全览", exact: true }).click();
    await expect(sidebar(page).locator('.overview-group[data-group="working"]')).toHaveCount(0);
    await views.getByRole("button", { name: "按 Bot", exact: true }).click();
    await allChip.click();
    await expect(row(alphaActive.id)).toBeVisible();
    await expect(row(alphaIdle.id)).toBeVisible();
  } finally {
    await page.close();
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("desktop filter counts stay solid badges while the phone inbox keeps its soft pills", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-filter-badges-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    const unread = await hub.store.createConversation("owner", ["alpha"], "Unread news", "unread");
    await hub.store.publishBotMessage("alpha", { conversationId: unread.id, status: "complete", blocks: [{ type: "text", text: "Draft ready" }] });
    const pending = await hub.store.createConversation("owner", ["alpha"], "Deploy approval", "pending");
    await hub.store.publishBotMessage("alpha", { conversationId: pending.id, status: "complete", blocks: [{ type: "card", title: "Deploy", elements: [
      { type: "button", text: "Allow once", actionId: "approve", value: { cctb_lark: "approval", requestId: "deploy", decision: "allow_once" } },
    ] }] });
    const working = await hub.store.createConversation("owner", ["alpha"], "Weekly report", "working");
    await hub.store.publishBotMessage("alpha", { conversationId: working.id, status: "streaming", blocks: [{ type: "text", text: "Working…" }] });
    await page.setViewportSize({ width: 1360, height: 820 });
    await pair(page, hub, "Mac mini");
    const paint = (node: ReturnType<Page["locator"]>) => node.evaluate(element => {
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, color: style.color, weight: style.fontWeight };
    });
    // Resolve a theme colour the way the badge would, so the amber check follows the palette.
    const resolve = (background: string, color: string) => page.evaluate(([background, color]) => {
      const probe = document.body.appendChild(document.createElement("span"));
      probe.style.background = background!; probe.style.color = color!;
      const style = getComputedStyle(probe), value = { background: style.backgroundColor, color: style.color };
      probe.remove();
      return value;
    }, [background, color]);
    const desktop = sidebar(page).getByRole("group", { name: "筛选会话", exact: true });
    for (const theme of ["light", "dark"]) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      await expect(desktop.locator(".sidebar-working-total")).toBeVisible();
      expect(await paint(desktop.locator(".sidebar-unread-total"))).toEqual({ background: "rgb(209, 62, 66)", color: "rgb(255, 255, 255)", weight: "700" });
      expect(await paint(desktop.locator(".sidebar-pending-total"))).toEqual({ ...await resolve("var(--orange)", "var(--bg)"), weight: "700" });
      expect(await paint(desktop.locator(".sidebar-working-total"))).toEqual({ background: "rgb(43, 108, 229)", color: "rgb(255, 255, 255)", weight: "700" });
    }
    await page.setViewportSize({ width: 412, height: 844 });
    await openMobileHome(page);
    const phone = workspace(page).locator(".mobile-home").getByRole("group", { name: "筛选会话", exact: true });
    const soft = {
      light: { unread: ["rgb(252, 235, 235)", "rgb(184, 45, 51)"], pending: ["rgb(253, 242, 223)", "rgb(140, 79, 0)"], working: ["rgb(234, 241, 254)", "rgb(31, 83, 181)"] },
      dark: { unread: ["rgb(59, 32, 36)", "rgb(248, 150, 155)"], pending: ["rgb(56, 42, 22)", "rgb(240, 188, 106)"], working: ["rgb(27, 44, 70)", "rgb(140, 185, 255)"] },
    };
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      await expect(phone.locator(".mh-chip .sidebar-working-total")).toBeVisible();
      for (const [kind, [background, color]] of Object.entries(soft[theme])) {
        expect(await paint(phone.locator(`.mh-chip .sidebar-${kind}-total`))).toEqual({ background, color, weight: "600" });
      }
    }
  } finally { await hub.close(); await rm(root, { recursive: true, force: true }); }
});
