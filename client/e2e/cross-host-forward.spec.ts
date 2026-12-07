import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CROSS_HOST_FORWARD_CAPABILITY } from "../../src/client-protocol/index.js";
import { HOST_PROFILE_KEY } from "../../src/hub/host-profile.js";
import { HubServer } from "../../src/hub/server.js";
import { avatarFixture } from "../../tests/helpers/avatar-fixture.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { messageAction } from "./fixtures/message-actions.js";
import { mobileHome, openMobileHome, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test.use({ serviceWorkers: "block" });

const workspace = (page: Page) => page.locator(".host-workspace:not([hidden])");

async function setHostName(hub: HubServer, name: string) {
  await hub.store.db.run(
    "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })],
  );
}

async function pairHost(page: Page, hub: HubServer, name: string, add: boolean, phone: boolean) {
  await setHostName(hub, name);
  if (!add) {
    await page.goto(hub.url);
  } else if (phone) {
    const home = page.locator(".host-workspace:not([hidden]) .mobile-home");
    await expect(home).toBeVisible();
    await home.getByRole("button", { name: "我的", exact: true }).click();
    await home.getByRole("button", { name: "设备与网络", exact: true }).click();
    await page.getByRole("dialog", { name: "设备与网络", exact: true }).getByRole("button", { name: /^此设备连接另一台主机/ }).click();
  } else {
    await clickAppAction(page, "连接另一台主机", workspace(page).getByRole("button", { name: "连接另一台主机", exact: true }));
  }
  await page.getByLabel("主机名称", { exact: true }).fill(name);
  await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  if (phone) {
    const home = page.locator(".host-workspace:not([hidden]) .mobile-home");
    await expect(home).toBeVisible();
    await home.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: /^消息/ }).click();
  } else {
    await waitForClientOnline(page);
  }
}

async function openChat(page: Page, title: string, phone: boolean) {
  if (phone) {
    await openMobileHome(page);
    await mobileHome(page).getByRole("navigation", { name: "主导航" }).getByRole("button", { name: /^消息/ }).click();
    await mobileHome(page).locator(".mh-row").filter({ has: page.getByText(title, { exact: true }) }).click();
  } else {
    await workspace(page).locator(".conversation-row").filter({ has: page.getByText(title, { exact: true }) }).click();
  }
  await expect(workspace(page).getByRole("heading", { name: title, exact: true, level: 1 })).toBeVisible();
}

async function uploadFixture(hub: HubServer, conversationId: string, name: string, mime: string, data: Buffer) {
  const { id } = await hub.attachments.create("owner", {
    conversationId,
    name,
    mime,
    size: data.length,
    sha256: createHash("sha256").update(data).digest("hex"),
  });
  await hub.attachments.putChunk("owner", id, 0, data);
  await hub.attachments.complete("owner", id);
  return id;
}

for (const width of [1360, 390]) {
  test(`cross-Host forward transfers text and attachments with Bot reply and preserves same-Host forwarding (${width}px)`, async ({ browser }) => {
    test.setTimeout(120_000);
    const phone = width <= 760;
    const root = await mkdtemp(path.join(os.tmpdir(), `cross-forward-${width}-`));
    const hubA = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
    const hubB = await HubServer.start({ stateDir: path.join(root, "b"), origins: [hubA.url] });
    const context = await browser.newContext({ viewport: { width, height: 844 } });
    const page = await context.newPage();
    try {
      await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
      const sourceA = await hubA.store.createConversation("owner", ["alpha"], "Alpha Research", "alpha_src");
      const sameTargetA = await hubA.store.createConversation("owner", ["alpha"], "Alpha Archive", "alpha_same");

      await hubB.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('beta','Beta Reviewer','fixture',1),('gamma','Gamma Writer','fixture',1)");
      const groupB = await hubB.store.createConversation("owner", ["beta", "gamma"], "Beta Launch", "beta_group", { type: "group" });
      const topicB = await hubB.store.createConversation("owner", [], "Release Notes", "beta_topic", { parentId: groupB.id });

      const textBytes = Buffer.from("Cross-Host brief content\n第二行测试内容");
      const pngBytes = avatarFixture(64, 64, 90);
      const fileId = await uploadFixture(hubA, sourceA.id, "brief.txt", "text/plain", textBytes);
      const imageId = await uploadFixture(hubA, sourceA.id, "chart.png", "image/png", pngBytes);
      const sourceMsg = await hubA.store.publishBotMessage("alpha", {
        conversationId: sourceA.id,
        blocks: [
          { type: "text", text: "Summary prepared on Host Alpha" },
          { type: "file", attachmentId: fileId, name: "brief.txt", mime: "text/plain", size: textBytes.length },
          { type: "image", attachmentId: imageId, title: "chart.png" },
        ],
      });

      await pairHost(page, hubA, "Host Alpha", false, phone);
      await pairHost(page, hubB, "Host Beta", true, phone);
      await openChat(page, sourceA.title, phone);

      await messageAction(page, workspace(page).locator(`[data-message-id="${sourceMsg.id}"]`), "转发消息");
      const dialog = page.getByRole("dialog", { name: "转发消息", exact: true });
      await expect(dialog).toBeVisible();

      // Dialog lists conversations and topics from both Hosts with Host headings and fits without horizontal overflow.
      await expect(dialog.locator(".forward-host-heading", { hasText: "Host Alpha" })).toBeVisible();
      await expect(dialog.locator(".forward-host-heading", { hasText: "Host Beta" })).toBeVisible();
      expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);

      // Search filters across Host names and topic titles.
      const search = dialog.getByRole("textbox", { name: "搜索转发目标", exact: true });
      await search.fill("Host Beta");
      await expect(dialog.getByRole("button", { name: `${sameTargetA.title} · Host Alpha`, exact: true })).toHaveCount(0);
      const topicButton = dialog.getByRole("button", { name: `${groupB.title} / ${topicB.title} · Host Beta`, exact: true });
      await expect(topicButton).toBeVisible();
      await topicButton.click();

      // Enable Bot reply using Host Beta's Bots (not Host Alpha's).
      await dialog.getByRole("checkbox", { name: "让 Bot 回复这条转发", exact: true }).check();
      await expect(dialog.getByRole("checkbox", { name: "Beta Reviewer", exact: true })).toBeChecked();
      await expect(dialog.getByRole("checkbox", { name: "Gamma Writer", exact: true })).not.toBeChecked();
      await expect(dialog.getByRole("checkbox", { name: "Alpha Bot", exact: true })).toHaveCount(0);

      await dialog.getByRole("button", { name: "确认转发", exact: true }).click();
      await expect(dialog).toHaveCount(0);

      // Target Hub receives the forwarded message with intact text, file, image, unverified user-forwarded metadata, and Bot delivery.
      await expect.poll(async () => (await hubB.store.snapshot("owner", topicB.id)).messages.length).toBe(1);
      const forwarded = (await hubB.store.snapshot("owner", topicB.id)).messages[0]!;
      expect(forwarded.authorType).toBe("user");
      expect(forwarded.authorId).toBe("owner");
      expect(forwarded.botSource).toBeUndefined();
      expect(forwarded.mentions).toEqual(["beta"]);
      expect(forwarded.forwardedFrom).toMatchObject({
        messageId: sourceMsg.id,
        conversationId: sourceA.id,
        conversationTitle: sourceA.title,
        authorName: "Alpha Bot",
        sourceHostName: "Host Alpha",
        crossHost: true,
      });
      const copiedFile = forwarded.blocks.find((b) => b.type === "file")!;
      const copiedImage = forwarded.blocks.find((b) => b.type === "image")!;
      expect(copiedFile.attachmentId).not.toBe(fileId);
      expect(copiedImage.attachmentId).not.toBe(imageId);
      expect(await readFile((await hubB.attachments.download({ botId: "beta" }, copiedFile.attachmentId)).path)).toEqual(textBytes);
      expect(await readFile((await hubB.attachments.download({ botId: "beta" }, copiedImage.attachmentId)).path)).toEqual(pngBytes);
      expect((await hubB.store.pendingForBot("beta")).some((m) => m.id === forwarded.id)).toBe(true);
      expect((await hubB.store.pendingForBot("gamma")).some((m) => m.id === forwarded.id)).toBe(false);

      // UI opens Host Beta's target topic and displays the forwarded origin naming Host Alpha and source conversation.
      const row = workspace(page).locator(`[data-message-id="${forwarded.id}"]`);
      await expect(row).toBeVisible();
      await expect(row).toContainText("Host Alpha · Alpha Research");
      await expect(row).toContainText("Summary prepared on Host Alpha");

      // Same-Host forwarding on Host Alpha remains completely unchanged.
      await openChat(page, sourceA.title, phone);
      await messageAction(page, workspace(page).locator(`[data-message-id="${sourceMsg.id}"]`), "转发消息");
      const sameDialog = page.getByRole("dialog", { name: "转发消息", exact: true });
      await sameDialog.getByRole("button", { name: `${sameTargetA.title} · Host Alpha`, exact: true }).click();
      await sameDialog.getByRole("checkbox", { name: "让 Bot 回复这条转发", exact: true }).uncheck();
      await sameDialog.getByRole("button", { name: "确认转发", exact: true }).click();
      await expect(sameDialog).toHaveCount(0);
      await expect.poll(async () => (await hubA.store.snapshot("owner", sameTargetA.id)).messages.length).toBe(1);
      const localCopy = (await hubA.store.snapshot("owner", sameTargetA.id)).messages[0]!;
      expect(localCopy.forwardedFrom?.crossHost).toBeUndefined();
      expect(localCopy.forwardedFrom?.messageId).toBe(sourceMsg.id);
    } finally {
      await context.close();
      await hubA.close();
      await hubB.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("cross-Host retry after dropped response does not duplicate and abort cleans up unreferenced uploads", async ({ browser }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "cross-forward-retry-"));
  const hubA = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const hubB = await HubServer.start({ stateDir: path.join(root, "b"), origins: [hubA.url] });
  const context = await browser.newContext({ viewport: { width: 1360, height: 844 } });
  const page = await context.newPage();
  try {
    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    const sourceA = await hubA.store.createConversation("owner", ["alpha"], "Source Alpha", "src_a");
    await hubB.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('beta','Beta Bot','fixture',1)");
    const targetB = await hubB.store.createConversation("owner", ["beta"], "Target Beta", "tgt_b");

    const fileA = await uploadFixture(hubA, sourceA.id, "retry.txt", "text/plain", Buffer.from("idempotent payload"));
    const msgRetry = await hubA.store.publishBotMessage("alpha", {
      conversationId: sourceA.id,
      blocks: [
        { type: "text", text: "Check idempotency on retry" },
        { type: "file", attachmentId: fileA, name: "retry.txt", mime: "text/plain", size: 18 },
      ],
    });

    const fileAbort1 = await uploadFixture(hubA, sourceA.id, "first.txt", "text/plain", Buffer.from("first abort file"));
    const fileAbort2 = await uploadFixture(hubA, sourceA.id, "second.txt", "text/plain", Buffer.from("second abort file"));
    const msgAbort = await hubA.store.publishBotMessage("alpha", {
      conversationId: sourceA.id,
      blocks: [
        { type: "text", text: "Interrupt mid-transfer" },
        { type: "file", attachmentId: fileAbort1, name: "first.txt", mime: "text/plain", size: 16 },
        { type: "file", attachmentId: fileAbort2, name: "second.txt", mime: "text/plain", size: 17 },
      ],
    });

    // Drop the first cross-Host forward HTTP response AFTER the server already committed it.
    let dropFirstPost = true;
    let releasePost!: () => void;
    const postHeld = new Promise<void>((resolve) => { releasePost = resolve; });
    let firstPostCommitted!: () => void;
    const postCommitted = new Promise<void>((resolve) => { firstPostCommitted = resolve; });
    const scopedUploads = `${hubB.url}/api/conversations/${targetB.id}/forward-cross-host/*/uploads`;
    const initIds: string[] = [];
    await page.route(scopedUploads, async (route) => {
      if (route.request().method() !== "POST" || route.request().postDataJSON()?.name !== "retry.txt") {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      initIds.push((await response.json()).id);
      if (initIds.length === 1) await route.abort("failed");
      else await route.fulfill({ response });
    });
    await page.route(`${hubB.url}/api/conversations/${targetB.id}/forward-cross-host`, async (route) => {
      if (dropFirstPost) {
        dropFirstPost = false;
        const response = await route.fetch();
        expect(response.status()).toBe(201);
        firstPostCommitted();
        await postHeld;
        await route.abort("failed").catch(() => undefined);
        return;
      }
      await route.continue();
    });

    await pairHost(page, hubA, "Host Alpha", false, false);
    await pairHost(page, hubB, "Host Beta", true, false);
    await openChat(page, sourceA.title, false);

    await messageAction(page, workspace(page).locator(`[data-message-id="${msgRetry.id}"]`), "转发消息");
    const dialog = page.getByRole("dialog", { name: "转发消息", exact: true });
    await dialog.getByRole("button", { name: `${targetB.title} · Host Beta`, exact: true }).click();
    await dialog.getByRole("button", { name: "确认转发", exact: true }).click();

    // Stop waiting after Hub commit and before the browser sees the response.
    await postCommitted;
    await dialog.getByRole("button", { name: "停止等待", exact: true }).click();
    releasePost();
    await expect(dialog.getByRole("alert")).toContainText("消息可能已送达");
    await expect(dialog.getByRole("checkbox", { name: "让 Bot 回复这条转发", exact: true })).toBeDisabled();
    expect((await hubB.store.snapshot("owner", targetB.id)).messages).toHaveLength(1);

    // Retry reuses the original request, including the attachment and Bot recipient.
    await dialog.getByRole("button", { name: "重试确认转发", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect((await hubB.store.snapshot("owner", targetB.id)).messages).toHaveLength(1);
    expect(await hubB.store.db.get("SELECT COUNT(*) AS count FROM deliveries WHERE bot_id='beta'")).toEqual({ count: 1 });
    expect(initIds).toHaveLength(2);
    expect(initIds[1]).toBe(initIds[0]);

    // An identical ordinary draft is left open while the forward starts.
    const draftId = await uploadFixture(hubB, targetB.id, "first.txt", "text/plain", Buffer.from("first abort file"));
    let releaseChunk!: () => void;
    const chunkHeld = new Promise<void>((resolve) => { releaseChunk = resolve; });
    let secondChunkStarted!: () => void;
    const chunkStored = new Promise<void>((resolve) => { secondChunkStarted = resolve; });
    await page.route(`${hubB.url}/api/uploads/*/0`, async (route) => {
      const id = new URL(route.request().url()).pathname.split("/")[3];
      const upload = await hubB.store.db.get<{ name: string }>("SELECT name FROM attachments WHERE id=?", [id]);
      if (upload?.name !== "second.txt") {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      secondChunkStarted();
      await chunkHeld;
      await route.abort("aborted").catch(() => undefined);
    });

    await openChat(page, sourceA.title, false);
    await messageAction(page, workspace(page).locator(`[data-message-id="${msgAbort.id}"]`), "转发消息");
    const abortDialog = page.getByRole("dialog", { name: "转发消息", exact: true });
    await abortDialog.getByRole("button", { name: `${targetB.title} · Host Beta`, exact: true }).click();
    await abortDialog.getByRole("button", { name: "确认转发", exact: true }).click();

    await chunkStored;
    expect(await hubB.store.db.get("SELECT complete FROM attachments WHERE name='second.txt'")).toMatchObject({ complete: 0 });
    await abortDialog.getByRole("button", { name: "取消", exact: true }).click();
    releaseChunk();
    await expect(abortDialog.getByRole("alert")).toContainText("已取消跨主机转发");

    // The complete forward copy and the partial upload both disappear. The
    // original draft still sends successfully with its original attachment ID.
    await expect.poll(async () => {
      const rows = await hubB.store.db.all<{ id: string }>("SELECT id FROM attachments WHERE conversation_id=? ORDER BY name", [targetB.id]);
      return rows.map((row) => row.id);
    }).toEqual([draftId, initIds[0]]);
    expect((await hubB.store.snapshot("owner", targetB.id)).messages).toHaveLength(1);
    const draft = await hubB.store.sendMessage("owner", { conversationId: targetB.id, clientMsgId: "ordinary_draft", text: "Original draft", attachments: [draftId] });
    expect(draft.message.blocks).toContainEqual(expect.objectContaining({ attachmentId: draftId }));
  } finally {
    await context.close();
    await hubA.close();
    await hubB.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy and offline target Hosts are shown as unavailable with clear reasons", async ({ browser }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "cross-forward-compat-"));
  const hubA = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const hubB = await HubServer.start({ stateDir: path.join(root, "b"), origins: [hubA.url] });
  const context = await browser.newContext({ viewport: { width: 1360, height: 844 } });
  const page = await context.newPage();
  let stripCapability = true;
  let offlineB = false;
  const socketsB = new Set<WebSocketRoute>();
  try {
    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    const sourceA = await hubA.store.createConversation("owner", ["alpha"], "Alpha Source", "src_a");
    const msg = await hubA.store.publishBotMessage("alpha", {
      conversationId: sourceA.id,
      blocks: [{ type: "text", text: "Check legacy and offline hosts" }],
    });
    await hubB.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('beta','Beta Bot','fixture',1)");
    const targetB = await hubB.store.createConversation("owner", ["beta"], "Legacy Beta Chat", "tgt_b");

    await page.route(`${hubB.url}/health`, (route) => (offlineB ? route.abort("internetdisconnected") : route.continue()));
    await page.routeWebSocket(hubB.url.replace("http", "ws") + "/ws", (ws) => {
      if (offlineB) { void ws.close({ code: 1012 }); return; }
      socketsB.add(ws);
      const server = ws.connectToServer();
      server.onMessage((raw) => {
        if (stripCapability && typeof raw === "string") {
          try {
            const parsed = JSON.parse(raw) as { type?: string; serverCapabilities?: string[] };
            if (parsed.type === "ready" && Array.isArray(parsed.serverCapabilities)) {
              parsed.serverCapabilities = parsed.serverCapabilities.filter((cap) => cap !== CROSS_HOST_FORWARD_CAPABILITY);
              ws.send(JSON.stringify(parsed));
              return;
            }
          } catch { /* forward raw frame */ }
        }
        ws.send(raw);
      });
      ws.onClose(() => { socketsB.delete(ws); return server.close(); });
    });

    await pairHost(page, hubA, "Host Alpha", false, false);
    await pairHost(page, hubB, "Host Beta", true, false);
    await openChat(page, sourceA.title, false);

    // 1. Legacy target Host (without CROSS_HOST_FORWARD_CAPABILITY) is shown as disabled with an update reason.
    await messageAction(page, workspace(page).locator(`[data-message-id="${msg.id}"]`), "转发消息");
    const dialog = page.getByRole("dialog", { name: "转发消息", exact: true });
    const betaBtn = dialog.getByRole("button", { name: `${targetB.title} · Host Beta`, exact: true });
    await expect(betaBtn).toBeDisabled();
    await expect(dialog).toContainText("目标主机版本较旧，请更新主机后使用跨主机转发");
    await dialog.getByRole("button", { name: "关闭转发", exact: true }).click();
    await expect(dialog).toHaveCount(0);

    // 2. Offline target Host is shown as disabled with an offline reason.
    stripCapability = false;
    offlineB = true;
    for (const sock of socketsB) void sock.close({ code: 1012 });
    await messageAction(page, workspace(page).locator(`[data-message-id="${msg.id}"]`), "转发消息");
    const offlineDialog = page.getByRole("dialog", { name: "转发消息", exact: true });
    await expect(offlineDialog).toContainText("主机未连接，连接后可跨主机转发");
    await expect(offlineDialog.getByRole("button", { name: `${targetB.title} · Host Beta`, exact: true })).toBeDisabled();
    await offlineDialog.getByRole("button", { name: "关闭转发", exact: true }).click();
  } finally {
    await context.close();
    await hubA.close();
    await hubB.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("cross-Host group reply uses target Host Bots, widens desktop Host filter, and fits 320px phone without duplicate unavailable reasons", async ({ browser }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "cross-forward-selfcheck-"));
  const hubA = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const hubB = await HubServer.start({ stateDir: path.join(root, "b"), origins: [hubA.url] });
  const desktopContext = await browser.newContext({ viewport: { width: 1360, height: 844 } });
  const phoneContext = await browser.newContext({ viewport: { width: 320, height: 640 } });
  const page = await desktopContext.newPage();
  const phonePage = await phoneContext.newPage();
  let offlineB = false;
  const socketsB = new Set<WebSocketRoute>();
  try {
    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    const sourceA = await hubA.store.createConversation("owner", ["alpha"], "Alpha Group Source", "src_grp_a");
    const msg = await hubA.store.publishBotMessage("alpha", {
      conversationId: sourceA.id,
      blocks: [{ type: "text", text: "Please triage this cross-Host group item" }],
    });

    await hubB.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('beta_one','Beta Planner','fixture',1),('beta_two','Beta Coder','fixture',1)");
    const groupB = await hubB.store.createConversation("owner", ["beta_one", "beta_two"], "Beta War Room", "grp_b", "group");

    await pairHost(page, hubA, "Host Alpha", false, false);
    await pairHost(page, hubB, "Host Beta", true, false);

    // Narrow the desktop Host filter to Host Alpha first.
    const hostFilter = workspace(page).getByLabel("筛选运行主机");
    await expect(hostFilter).toBeVisible();
    const alphaOption = await hostFilter.locator("option", { hasText: "Host Alpha" }).getAttribute("value");
    expect(alphaOption).toBeTruthy();
    await hostFilter.selectOption(alphaOption!);

    await openChat(page, sourceA.title, false);
    await messageAction(page, workspace(page).locator(`[data-message-id="${msg.id}"]`), "转发消息");
    const dialog = page.getByRole("dialog", { name: "转发消息", exact: true });

    // Select Host Beta group, enable reply, verify only Host Beta group Bots are offered.
    await dialog.getByRole("button", { name: `${groupB.title} · Host Beta`, exact: true }).click();
    await dialog.getByLabel("让 Bot 回复这条转发").check();
    const botGroup = dialog.getByLabel("转发后回复的 Bot");
    await expect(botGroup.getByRole("checkbox", { name: "Beta Planner", exact: true })).toBeVisible();
    await expect(botGroup.getByRole("checkbox", { name: "Beta Coder", exact: true })).toBeVisible();
    await expect(botGroup.getByRole("checkbox", { name: "Alpha Bot", exact: true })).toHaveCount(0);

    // Switch back to Host Alpha then back to Host Beta to verify recipient state resets cleanly.
    await dialog.getByRole("button", { name: `${sourceA.title} · Host Alpha`, exact: true }).click();
    await expect(botGroup.getByRole("checkbox", { name: "Alpha Bot", exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: `${groupB.title} · Host Beta`, exact: true }).click();
    await dialog.getByLabel("让 Bot 回复这条转发").check();
    await botGroup.getByRole("checkbox", { name: "Beta Planner", exact: true }).click(); // uncheck default first
    await botGroup.getByRole("checkbox", { name: "Beta Coder", exact: true }).click();
    await dialog.getByRole("button", { name: "确认转发", exact: true }).click();
    await expect(dialog).toHaveCount(0);

    // Desktop Host filter widens back to All Hosts and opens Host Beta's group chat.
    await expect(hostFilter).toHaveValue("");
    await expect(workspace(page)).toContainText("Please triage this cross-Host group item");
    const delivered = await hubB.store.db.all<{ bot_id: string }>("SELECT bot_id FROM deliveries");
    expect(delivered.map((d) => d.bot_id)).toEqual(["beta_two"]);

    // 320px narrow phone check with long Host name and an empty offline Host (no duplicate reason, no horizontal overflow).
    const hubEmpty = await HubServer.start({ stateDir: path.join(root, "empty"), origins: [hubA.url] });
    try {
      await phonePage.route(`${hubEmpty.url}/health`, (route) => (offlineB ? route.abort("internetdisconnected") : route.continue()));
      await phonePage.routeWebSocket(hubEmpty.url.replace("http", "ws") + "/ws", (ws) => {
        if (offlineB) { void ws.close({ code: 1012 }); return; }
        socketsB.add(ws);
        const server = ws.connectToServer();
        server.onMessage((raw) => ws.send(raw));
        ws.onClose(() => { socketsB.delete(ws); return server.close(); });
      });
      await pairHost(phonePage, hubA, "Host Alpha Workstation", false, true);
      await pairHost(phonePage, hubEmpty, "VeryLongRemoteStudioHostNameFor320pxCheck", true, true);
      offlineB = true;
      for (const sock of socketsB) void sock.close({ code: 1012 });
      await openChat(phonePage, sourceA.title, true);
      await messageAction(phonePage, workspace(phonePage).locator(`[data-message-id="${msg.id}"]`), "转发消息");
      const phoneDialog = phonePage.getByRole("dialog", { name: "转发消息", exact: true });
      await expect(phoneDialog).toBeVisible();
      await expect(phoneDialog.getByText("主机未连接，连接后可跨主机转发", { exact: true })).toHaveCount(1);
      const overflow = await phoneDialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      expect(overflow).toBe(false);
    } finally {
      await hubEmpty.close();
    }
  } finally {
    await desktopContext.close();
    await phoneContext.close();
    await hubA.close();
    await hubB.close();
    await rm(root, { recursive: true, force: true });
  }
});
