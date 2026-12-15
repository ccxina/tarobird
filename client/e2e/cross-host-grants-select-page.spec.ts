import { test, expect, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { networkManifestSchema } from "../../src/client-protocol/private-network.js";
import { hashSecret } from "../../src/hub/auth.js";
import { messageHostId } from "../../src/hub/bot-messages.js";
import { networkId } from "../../src/hub/private-network.js";
import { HubServer } from "../../src/hub/server.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { openSettings } from "./fixtures/settings.js";

test.use({ serviceWorkers: "block", actionTimeout: 15_000 });

const guard = async () => undefined;

async function openCrossHostGrants(page: Page) {
  await openSettings(page);
  const back = page.getByRole("button", { name: "返回设置分类", exact: true });
  if (await back.isVisible()) await back.click();
  await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: /^Bot 消息授权/ }).click();
  await page.getByRole("button", { name: "跨主机", exact: true }).click();
}

async function setupCrossHostFixture(page: Page, receivingBots: [string, string][]) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cross-grants-select-page-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "receiver"), clientDir: path.resolve("dist") });
  const peer = await HubServer.start({ stateDir: path.join(root, "sender"), origins: [hub.url] });
  await hub.profile.update({ name: "授权接收主机", revision: 0 });
  await peer.profile.update({ name: "来源电脑", revision: 0 });

  for (const [id, name] of receivingBots) {
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,'codex')",
      [id, name, hashSecret(randomBytes(16).toString("base64url"))],
    );
  }
  await peer.store.db.run(
    "INSERT INTO bots(id,name,secret_hash,engine) VALUES('remote','来源助手','fixture','codex')",
  );
  await peer.store.db.run(
    "INSERT INTO bots(id,name,secret_hash,role) VALUES('worker','隐藏执行者','fixture','worker')",
  );

  const nonce = randomBytes(32).toString("base64url");
  const manifest = networkManifestSchema.parse({
    v: 2,
    id: networkId(hub.auth.publicKey, nonce),
    name: "跨主机批量选择验收网",
    authorityKey: hub.auth.publicKey,
    genesisNonce: nonce,
    revision: 1,
    hosts: [hub, peer].map((item, idx) => ({
      publicKey: item.auth.publicKey,
      name: idx ? "来源电脑" : "授权接收主机",
      routes: [],
      protocol: 2,
      state: "active",
      revoked: false,
    })),
    devices: [],
    revokedMembers: [],
    blockedBindings: [],
  });
  const membership = { manifest, signature: hub.auth.signNetworkManifest(manifest) };
  for (const item of [hub, peer]) {
    await item.store.db.run(
      "INSERT INTO meta(key,value) VALUES('private-network:v1',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      [JSON.stringify({ v: 1, routes: [], membership, imported: {}, revokedMembers: [], revokedHosts: [], retiredNetworks: [], admissions: [], peers: [], proofs: [], intents: {}, lastSyncedAt: Date.now(), waiting: false })],
    );
  }
  const peerHostId = messageHostId(peer.auth.publicKey);

  const pairAll = async () => {
    await page.goto(hub.url);
    await page.getByLabel("主机名称", { exact: true }).fill("授权接收主机");
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page);

    await clickAppAction(page, "连接另一台主机");
    await page.getByLabel("主机名称", { exact: true }).fill("来源电脑");
    await page.getByLabel("Hub 地址", { exact: true }).fill(peer.url);
    await preparePairing(page, peer);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await peer.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await page.getByLabel("筛选运行主机").filter({ visible: true }).first().selectOption({ label: "授权接收主机" });
  };

  return {
    hub,
    peer,
    peerHostId,
    pairAll,
    close: async () => {
      await peer.close();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("Select all on this page handles partial selection, discard, search with outside selection, disabled rows, revoke-only list, save readback, and responsive layouts", async ({ page }, info) => {
  const receivingBots: [string, string][] = [
    ["alpha", "开发精灵"],
    ["beta", "复核助手"],
    ["gamma", "资料助手"],
    ["delta", "设计助手"],
    ["ops_1", "运营甲"],
    ["ops_2", "运营乙"],
    ["ops_3", "运营丙"],
    ["ops_4", "运营丁"],
  ];
  const f = await setupCrossHostFixture(page, receivingBots);
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  try {
    // Seed: deleted target Bot (revoke-only), existing grant outside search filter (alpha -> remote),
    // and non-live source Bot (stale_bot -> beta) so disabled rows coexist with one revocable row.
    await f.hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine) VALUES('deleted_target','已删接收方','fixture','codex')",
    );
    await f.hub.botMessages.grant({ sourceHost: f.peerHostId, sourceBot: "remote", targetBot: "alpha" }, guard);
    await f.hub.botMessages.grant({ sourceHost: f.peerHostId, sourceBot: "remote", targetBot: "deleted_target" }, guard);
    await f.hub.store.db.run("UPDATE bots SET deleted_at=? WHERE id='deleted_target'", [Date.now() - 1000]);
    await f.hub.botMessages.grant({ sourceHost: f.peerHostId, sourceBot: "stale_bot", targetBot: "beta" }, guard);
    // Historical grant for a known internal worker belongs strictly to the revoke-only section.
    await f.hub.botMessages.grant({ sourceHost: f.peerHostId, sourceBot: "worker", targetBot: "alpha" }, guard);

    await f.pairAll();
    let writes = 0;
    await page.route("**/api/bot-messages/cross-host-grants", async (route) => {
      if (route.request().method() === "POST") writes++;
      await route.continue();
    });

    await openCrossHostGrants(page);
    const p = page.locator(".cross-host-message-grants");
    const selectPage = p.getByRole("checkbox", { name: "全选本页", exact: true });
    const search = p.getByRole("textbox", { name: "查找接收方 Bot", exact: true });
    const saveButton = p.getByRole("button", { name: "保存授权", exact: true });
    const discardButton = p.getByRole("button", { name: "放弃修改", exact: true });

    await p.getByLabel("发送方 Bot", { exact: true }).selectOption("remote");
    // 1. Partial selection (1 of 8 already granted -> indeterminate = true, checked = false).
    await expect(p.getByText("已选择 1 个", { exact: true })).toBeVisible();
    await expect(selectPage).not.toBeChecked();
    await expect(selectPage).toHaveJSProperty("indeterminate", true);
    await expect.poll(() => selectPage.evaluate((node) => {
      const mark = getComputedStyle(node, "::before");
      return {
        transform: mark.transform,
        maskImage: mark.maskImage || mark.webkitMaskImage,
      };
    })).toEqual({
      transform: "none",
      maskImage: expect.stringMatching(/M5(?:%20|\s)12h14/),
    });
    await expect(p.locator(".cross-grants-unavailable")).toContainText("已删接收方");
    await page.screenshot({ path: info.outputPath("cross-grants-select-page-partial.png"), animations: "disabled" });

    // Select all on page -> draft only (0 writes), 8/8 checked, discard restores partial cleanly.
    await selectPage.click();
    await expect(selectPage).toBeChecked();
    await expect(selectPage).toHaveJSProperty("indeterminate", false);
    await expect(p.getByText("已选择 8 个", { exact: true })).toBeVisible();
    await expect(saveButton).toBeEnabled();
    expect(writes).toBe(0);

    await discardButton.click();
    await expect(p.getByText("已选择 1 个", { exact: true })).toBeVisible();
    await expect(selectPage).not.toBeChecked();
    await expect(selectPage).toHaveJSProperty("indeterminate", true);
    await expect(saveButton).toBeDisabled();
    expect(writes).toBe(0);

    // 2. Filtered list with already-selected recipient ("开发精灵" / alpha) OUTSIDE the filter.
    await search.fill("助手");
    await expect(p.locator(".message-grants-target")).toHaveCount(3);
    await expect(p.getByText("已选择 1 个", { exact: true })).toBeVisible();
    await expect(selectPage).not.toBeChecked();
    await expect(selectPage).toHaveJSProperty("indeterminate", false);

    // Ticking one row in the filter transitions Select all on this page to partial.
    await p.getByRole("checkbox", { name: "允许 来源电脑 · 来源助手 → 复核助手", exact: true }).check();
    await expect(p.getByText("已选择 2 个", { exact: true })).toBeVisible();
    await expect(selectPage).not.toBeChecked();
    await expect(selectPage).toHaveJSProperty("indeterminate", true);

    // Select all on this filtered page selects all 3 matching rows and keeps alpha outside filter untouched.
    await selectPage.click();
    await expect(selectPage).toBeChecked();
    await expect(selectPage).toHaveJSProperty("indeterminate", false);
    await expect(p.getByText("已选择 4 个", { exact: true })).toBeVisible();
    expect(writes).toBe(0);

    // Clear search: alpha + 3 matching rows checked, 4 other rows still unchecked -> partial state.
    await search.fill("");
    await expect(p.locator(".message-grants-target")).toHaveCount(8);
    await expect(p.getByRole("checkbox", { name: "允许 来源电脑 · 来源助手 → 开发精灵", exact: true })).toBeChecked();
    await expect(p.getByRole("checkbox", { name: "允许 来源电脑 · 来源助手 → 运营甲", exact: true })).not.toBeChecked();
    await expect(selectPage).not.toBeChecked();
    await expect(selectPage).toHaveJSProperty("indeterminate", true);

    // Re-filter and uncheck Select all on this page -> unchecks only filtered rows, leaves alpha checked & dirty=false.
    await search.fill("助手");
    await expect(selectPage).toBeChecked();
    await selectPage.click();
    await expect(selectPage).not.toBeChecked();
    await expect(p.getByText("已选择 1 个", { exact: true })).toBeVisible();
    await expect(saveButton).toBeDisabled();
    expect(writes).toBe(0);

    // Re-select filtered page and click Save grants -> single atomic write & verified Hub readback.
    await selectPage.click();
    await expect(p.getByText("已选择 4 个", { exact: true })).toBeVisible();
    expect(writes).toBe(0);
    await saveButton.click();
    await expect(p.getByRole("status")).toHaveText("已保存授权，并从接收主机核对生效。");
    expect(writes).toBe(1);

    const saved = (await f.hub.botMessages.readCrossHostGrants("owner", guard)).grants;
    const remoteTargets = saved
      .filter((edge) => edge.sourceHost === f.peerHostId && edge.sourceBot === "remote")
      .map((edge) => edge.targetBot)
      .sort();
    expect(remoteTargets).toEqual(["alpha", "beta", "deleted_target", "delta", "gamma"]);
    // Revoke-only edge and unrelated sender grant are untouched.
    expect(saved).toContainEqual({ sourceHost: f.peerHostId, sourceBot: "stale_bot", targetBot: "beta" });

    // 3. Disabled rows (non-live source Bot) & internal worker remain untouched.
    await search.fill("");
    await p.getByLabel("发送方 Bot", { exact: true }).selectOption("stale_bot");
    const disabledAlpha = p.getByRole("checkbox", { name: "允许 来源电脑 · stale_bot → 开发精灵", exact: true });
    const revocableBeta = p.getByRole("checkbox", { name: "允许 来源电脑 · stale_bot → 复核助手", exact: true });
    await expect(disabledAlpha).toBeDisabled();
    await expect(disabledAlpha).not.toBeChecked();
    await expect(revocableBeta).toBeEnabled();
    await expect(revocableBeta).toBeChecked();
    await expect(selectPage).toBeEnabled();
    await expect(selectPage).toBeChecked();
    await selectPage.click();
    await expect(revocableBeta).not.toBeChecked();
    await expect(disabledAlpha).toBeDisabled();
    await expect(disabledAlpha).not.toBeChecked();
    await selectPage.click();
    await expect(revocableBeta).toBeChecked();
    await expect(disabledAlpha).not.toBeChecked();
    await expect(saveButton).toBeDisabled();

    // Internal worker with a historical grant belongs exclusively to the revoke-only section:
    // ordinary rows and Select all on this page stay disabled/unchecked, zero drafts are created,
    // and the dedicated revoke button remains enabled.
    await expect(p.locator(".cross-grants-unavailable")).toContainText("来源为内部执行者，仅可撤销");
    await p.getByText("说明与手动 Bot ID", { exact: true }).click();
    await p.getByRole("button", { name: "使用 Bot ID", exact: true }).click();
    await p.getByLabel("发送方 Bot ID", { exact: true }).fill("worker");
    const workerAlphaRow = p.getByRole("checkbox", { name: "允许 来源电脑 · worker → 开发精灵", exact: true });
    await expect(workerAlphaRow).toBeDisabled();
    await expect(workerAlphaRow).not.toBeChecked();
    await expect(selectPage).toBeDisabled();
    await expect(selectPage).not.toBeChecked();
    await expect(selectPage).toHaveJSProperty("indeterminate", false);
    await expect(p.getByText("已选择 0 个", { exact: true })).toBeVisible();
    await expect(saveButton).toBeDisabled();
    await expect(p.locator(".cross-grants-unavailable").getByRole("button", { name: "撤销 来源电脑 · worker → 授权接收主机 · 开发精灵", exact: true })).toBeEnabled();
    await p.getByRole("button", { name: "从列表选择 Bot", exact: true }).click();
    await p.getByLabel("发送方 Bot", { exact: true }).selectOption("remote");

    // 4. English locale + responsive layout check at 1360px, 390px, and 320px.
    await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: /^通用/ }).click();
    await page.locator("#language").selectOption("en");
    await page.getByRole("navigation", { name: "Settings categories" }).getByRole("button", { name: /^Bot message permissions/ }).click();
    await page.getByRole("button", { name: "Cross-host", exact: true }).click();
    await p.getByLabel("Sending Bot", { exact: true }).selectOption("remote");
    const selectPageEn = p.getByRole("checkbox", { name: "Select all on this page", exact: true });
    await expect(selectPageEn).toBeVisible();
    await expect(selectPageEn).toHaveJSProperty("indeterminate", true);
    await expect(p.getByText("4 selected", { exact: true })).toBeVisible();
    for (const width of [1360, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(() => p.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    }
    await page.screenshot({ path: info.outputPath("cross-grants-select-page-en-320.png"), animations: "disabled" });

    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});

test("Select all on this page respects the 100-row display limit, includes scrolled rows, preserves grants past row 100, and writes only on Save", async ({ page }) => {
  const receivingBots: [string, string][] = Array.from({ length: 105 }, (_, index) => {
    const num = String(index + 1).padStart(3, "0");
    return [`bot_${num}`, `批量助手 ${num}`];
  });
  const f = await setupCrossHostFixture(page, receivingBots);
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  try {
    // Pre-existing grant past the 100-row cap must stay untouched when selecting the first 100 rows.
    await f.hub.botMessages.grant({ sourceHost: f.peerHostId, sourceBot: "remote", targetBot: "bot_103" }, guard);
    await f.pairAll();

    let writes = 0;
    await page.route("**/api/bot-messages/cross-host-grants", async (route) => {
      if (route.request().method() === "POST") writes++;
      await route.continue();
    });

    await openCrossHostGrants(page);
    const p = page.locator(".cross-host-message-grants");
    const selectPage = p.getByRole("checkbox", { name: "全选本页", exact: true });
    const search = p.getByRole("textbox", { name: "查找接收方 Bot", exact: true });
    const saveButton = p.getByRole("button", { name: "保存授权", exact: true });

    await expect(p.locator(".message-grants-target")).toHaveCount(100);
    await expect(p.getByText("仅显示前 100 个，请搜索缩小范围。", { exact: true })).toBeVisible();
    await expect(p.getByText("已选择 1 个", { exact: true })).toBeVisible();
    await expect(selectPage).not.toBeChecked();
    await expect(selectPage).toHaveJSProperty("indeterminate", false);

    // Click Select all on this page -> selects all 100 displayed rows (including scrolled row #100), 0 writes.
    await selectPage.click();
    expect(writes).toBe(0);
    await expect(selectPage).toBeChecked();
    await expect(selectPage).toHaveJSProperty("indeterminate", false);
    await expect(p.getByText("已选择 101 个", { exact: true })).toBeVisible();

    const row100 = p.getByRole("checkbox", { name: "允许 来源电脑 · 来源助手 → 批量助手 100", exact: true });
    await row100.scrollIntoViewIfNeeded();
    await expect(row100).toBeChecked();

    // Filter to rows 100..105: row 100 (selected on page) and row 103 (pre-existing) are checked; 101/102/104/105 remain unchecked.
    await search.fill("批量助手 10");
    await expect(p.locator(".message-grants-target")).toHaveCount(6);
    await expect(selectPage).not.toBeChecked();
    await expect(selectPage).toHaveJSProperty("indeterminate", true);
    await expect(p.getByRole("checkbox", { name: "允许 来源电脑 · 来源助手 → 批量助手 100", exact: true })).toBeChecked();
    await expect(p.getByRole("checkbox", { name: "允许 来源电脑 · 来源助手 → 批量助手 103", exact: true })).toBeChecked();
    for (const num of ["101", "102", "104", "105"]) {
      await expect(p.getByRole("checkbox", { name: `允许 来源电脑 · 来源助手 → 批量助手 ${num}`, exact: true })).not.toBeChecked();
    }

    // Clear filter and save -> exactly 1 write; readback confirms bots 001..100 + 103 only.
    await search.fill("");
    await expect(selectPage).toBeChecked();
    expect(writes).toBe(0);
    await saveButton.click();
    await expect(p.getByRole("status")).toHaveText("已保存授权，并从接收主机核对生效。");
    expect(writes).toBe(1);

    const savedTargets = (await f.hub.botMessages.readCrossHostGrants("owner", guard)).grants
      .filter((edge) => edge.sourceHost === f.peerHostId && edge.sourceBot === "remote")
      .map((edge) => edge.targetBot)
      .sort();
    const expectedTargets = [
      ...Array.from({ length: 100 }, (_, i) => `bot_${String(i + 1).padStart(3, "0")}`),
      "bot_103",
    ].sort();
    expect(savedTargets).toEqual(expectedTargets);
    expect(savedTargets).not.toContain("bot_101");
    expect(savedTargets).not.toContain("bot_102");
    expect(savedTargets).not.toContain("bot_104");
    expect(savedTargets).not.toContain("bot_105");

    // Explicit refresh confirms persisted readback in UI.
    await p.getByRole("button", { name: "刷新跨主机授权", exact: true }).click();
    await expect(p.getByText("已选择 101 个", { exact: true })).toBeVisible();
    await expect(selectPage).toBeChecked();
    await expect(selectPage).toHaveJSProperty("indeterminate", false);

    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});

test("sender reconnect identifying an internal worker clears ordinary revoke drafts and unlocks dedicated revocation", async ({ page }) => {
  const receivingBots: [string, string][] = [
    ["alpha", "开发精灵"],
    ["beta", "复核助手"],
    ["gamma", "资料助手"],
    ["delta", "设计助手"],
    ["ops_1", "运营甲"],
    ["ops_2", "运营乙"],
    ["ops_3", "运营丙"],
  ];
  const f = await setupCrossHostFixture(page, receivingBots);
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  try {
    await f.hub.botMessages.grant({ sourceHost: f.peerHostId, sourceBot: "worker", targetBot: "alpha" }, guard);
    await f.hub.botMessages.grant({ sourceHost: f.peerHostId, sourceBot: "remote", targetBot: "beta" }, guard);

    let blockPeerWs = false;
    const peerSockets: Array<{ close: () => void }> = [];
    const peerHostPort = new URL(f.peer.url).host;
    await page.routeWebSocket(new RegExp(`^wss?://${peerHostPort.replaceAll(".", "\\.")}/`), (ws) => {
      if (blockPeerWs) {
        ws.close();
        return;
      }
      const server = ws.connectToServer();
      peerSockets.push({ close: () => { try { ws.close(); } catch {} try { server.close(); } catch {} } });
      ws.onMessage((msg) => server.send(msg));
      server.onMessage((msg) => ws.send(msg));
    });

    await f.pairAll();
    let writes = 0;
    await page.route("**/api/bot-messages/cross-host-grants", async (route) => {
      if (route.request().method() === "POST") writes++;
      await route.continue();
    });

    await openCrossHostGrants(page);
    const p = page.locator(".cross-host-message-grants");
    const selectPage = p.getByRole("checkbox", { name: "全选本页", exact: true });
    const search = p.getByRole("textbox", { name: "查找接收方 Bot", exact: true });
    const saveButton = p.getByRole("button", { name: "保存授权", exact: true });
    const dedicatedRevoke = p.locator(".cross-grants-unavailable").getByRole("button", { name: "撤销 来源电脑 · worker → 授权接收主机 · 开发精灵", exact: true });

    await p.getByText("说明与手动 Bot ID", { exact: true }).click();
    await p.getByRole("button", { name: "使用 Bot ID", exact: true }).click();
    await p.getByLabel("发送方 Bot ID", { exact: true }).fill("worker");
    await expect(p.getByRole("alert")).toContainText("内部执行者不参与手动消息授权");

    // Disconnect only the sender Hub WebSocket: worker role is temporarily unknown, so ordinary form enables.
    blockPeerWs = true;
    for (const sock of peerSockets.splice(0)) sock.close();
    await expect(p.getByRole("alert")).toHaveCount(0);
    await search.fill("开发精灵");
    await expect(selectPage).toBeEnabled();
    await expect(selectPage).toBeChecked();

    // Uncheck via Select all on this page -> creates an ordinary revoke draft while offline (0 POSTs).
    await selectPage.click();
    await expect(selectPage).not.toBeChecked();
    await expect(saveButton).toBeEnabled();
    expect(writes).toBe(0);

    // Reconnect sender Hub -> App re-identifies worker, clears the invalid ordinary draft, disables Save/rows/Select-all, and unlocks dedicated revoke.
    blockPeerWs = false;
    await expect(p.getByRole("alert")).toContainText("内部执行者不参与手动消息授权", { timeout: 15_000 });
    await expect(saveButton).toBeDisabled();
    await expect(selectPage).toBeDisabled();
    await expect(selectPage).not.toBeChecked();
    await expect(selectPage).toHaveJSProperty("indeterminate", false);
    const alphaRow = p.getByRole("checkbox", { name: "允许 来源电脑 · worker → 开发精灵", exact: true });
    await expect(alphaRow).toBeDisabled();
    await expect(alphaRow).not.toBeChecked();
    await expect(dedicatedRevoke).toBeEnabled();
    expect(writes).toBe(0);

    // Confirm dedicated revoke removes only the worker grant and preserves the ordinary grant.
    await dedicatedRevoke.click();
    await expect(p.getByRole("status")).toHaveText("已撤销授权，并从接收主机核对生效。");
    expect(writes).toBe(1);
    const remaining = (await f.hub.botMessages.readCrossHostGrants("owner", guard)).grants;
    expect(remaining).toEqual([{ sourceHost: f.peerHostId, sourceBot: "remote", targetBot: "beta" }]);
    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});

test("two owner-managed hosts verify both pair consents, preserve manual grants, and retry only the missing side", async ({ page }) => {
  const f = await setupCrossHostFixture(page, [["alpha", "接收助手"], ["beta", "复核助手"]]);
  const receiverId = messageHostId(f.hub.auth.publicKey);
  try {
    await f.hub.botMessages.grant({ sourceHost: f.peerHostId, sourceBot: "remote", targetBot: "alpha" }, guard);
    await f.pairAll();
    const writes: { origin: string; enabled: boolean }[] = [];
    let rejectPeer = true;
    await page.route("**/api/bot-messages/cross-host-grants", async route => {
      if (route.request().method() !== "POST") return route.continue();
      const { command } = route.request().postDataJSON();
      if (command.operation !== "cross-host-pair-grant") return route.continue();
      const origin = new URL(route.request().url()).origin;
      writes.push({ origin, enabled: command.enabled });
      if (origin === f.peer.url && rejectPeer) {
        rejectPeer = false;
        return route.abort();
      }
      return route.continue();
    });
    await openCrossHostGrants(page);
    const pair = page.getByRole("region", { name: "双方主机 Bot 双向互通" });
    const checkbox = pair.getByRole("checkbox", { name: "双方主机 Bot 双向互通" });
    await expect(pair).toContainText("授权接收主机 ↔ 来源电脑");
    await expect(pair).toContainText("现有和新建的普通 Bot");
    const manual = page.getByRole("checkbox", { name: "允许 来源电脑 · 来源助手 → 复核助手" });
    await manual.check();
    await expect(checkbox).toBeDisabled();
    await expect(manual).toBeChecked();
    expect(writes).toHaveLength(0);
    await page.getByRole("button", { name: "放弃修改", exact: true }).click();
    await expect(checkbox).toBeEnabled();
    await checkbox.click();
    await expect(pair).toContainText("来源电脑 → 授权接收主机 · 已同意");
    await expect(pair).toContainText("授权接收主机 → 来源电脑 · 未同意");
    await expect(checkbox).not.toBeChecked();
    await expect(checkbox).toHaveJSProperty("indeterminate", true);
    expect(writes).toHaveLength(2);

    await pair.getByRole("button", { name: "重试开启双向互通", exact: true }).click();
    await expect(checkbox).toBeChecked();
    expect(writes).toHaveLength(3);
    expect(writes.at(-1)).toEqual({ origin: f.peer.url, enabled: true });
    await expect(manual).not.toBeChecked();

    await page.getByRole("button", { name: "本机", exact: true }).click();
    await page.getByRole("button", { name: "跨主机", exact: true }).click();
    await expect(checkbox).toBeChecked();
    await checkbox.click();
    await expect(pair).toContainText("来源电脑 → 授权接收主机 · 未同意");
    await expect(pair).toContainText("授权接收主机 → 来源电脑 · 未同意");
    await expect(checkbox).not.toBeChecked();
    expect(writes).toHaveLength(5);
    const [receiver, peer] = await Promise.all([
      f.hub.botMessages.readCrossHostGrants("owner", guard),
      f.peer.botMessages.readCrossHostGrants("owner", guard),
    ]);
    expect(receiver.mutual?.sources).not.toContain(f.peerHostId);
    expect(peer.mutual?.sources).not.toContain(receiverId);
    expect(receiver.grants).toEqual([{ sourceHost: f.peerHostId, sourceBot: "remote", targetBot: "alpha" }]);
    expect(peer.grants).toEqual([]);
  } finally { await f.close(); }
});
