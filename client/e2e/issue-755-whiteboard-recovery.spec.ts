import { test, expect, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import type { WorkbenchBroker } from "../../src/hub/workbench.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { singleHostCacheName } from "./fixtures/cache.js";
import { selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { workbenchContentTargets } from "./fixtures/workbench-targets.js";
import { imageViewerFixture } from "./fixtures/image-viewer.js";
import { createFromStartPage } from "./fixtures/side-panel.js";

test.use({ serviceWorkers: "block" });
const panel = (page: Page) => page.getByRole("complementary", { name: "工作台", exact: true });

async function startAnnotatedFixture(page: Page) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "issue-755-wb-"));
  const hub = await HubServer.start({ stateDir: directory, clientDir: path.resolve(process.env.TAROBOT_E2E_CLIENT_DIR ?? "dist") });
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','改图助手','fixture')");
  const conversation = await hub.store.createConversation("owner", ["alpha"], "白板恢复测试", "wb_755_chat");
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await waitForClientOnline(page);
  await showDisconnectedBots(page);
  await selectConversation(page, conversation.title);

  await page.getByRole("button", { name: "侧边栏", exact: true }).click();
  const broker = (hub as unknown as { workbench: WorkbenchBroker }).workbench;
  const actor = { userId: "owner", conversationId: conversation.id, validate: async () => undefined };
  await expect.poll(async () => (await workbenchContentTargets(broker, actor)).length).toBe(1);
  const created = await broker.request(actor, { requestId: "issue-755-board", operation: "whiteboard.create", payload: { title: "原图白板" } });
  expect(created).toMatchObject({ status: "applied", saved: true });
  const boardId = (created.result as { tabId: string }).tabId;

  const addAnnotationDraft = async () => {
    const png = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 96;
      canvas.height = 64;
      const context = canvas.getContext("2d")!;
      context.fillStyle = "#faecd2";
      context.fillRect(0, 0, 96, 64);
      context.fillStyle = "#74655c";
      context.fillRect(24, 16, 48, 32);
      return canvas.toDataURL("image/png").split(",")[1]!;
    });
    const activePane = panel(page).locator(".workbench-pane-active");
    await activePane.locator('input[accept^=".excalidraw"]').setInputFiles({
      name: "original.png",
      mimeType: "image/png",
      buffer: Buffer.from(png, "base64"),
    });
    await expect(activePane.locator(".workbench-canvas")).toHaveAttribute("data-board-revision", /^[1-9]/);
    await activePane.getByRole("button", { name: "发给 Bot", exact: true }).click();
    await page.getByRole("dialog", { name: "发送改图材料", exact: true }).getByRole("button", { name: "加入聊天草稿", exact: true }).click();
    await expect(page.locator(".workbench-draft-notice")).toBeVisible();
    await expect(page.getByLabel("草稿状态", { exact: true })).toHaveText("草稿已保存");
  };

  await addAnnotationDraft();
  return {
    hub,
    conversation,
    broker,
    actor,
    boardId,
    addAnnotationDraft,
    close: async () => {
      await page.close();
      await hub.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("removing annotation attachments auto-clears stale whiteboard draft and unblocks ordinary chat", async ({ page }) => {
  const fixture = await startAnnotatedFixture(page);
  try {
    // Close workbench so a stale draft would previously trap every subsequent send.
    await panel(page).getByRole("button", { name: "返回聊天", exact: true }).click();
    await expect(page.locator(".workbench-draft-notice")).toBeVisible();
    // Remove one bound annotation file: workbench binding must auto-clear immediately.
    await page.locator(".draft-file-remove").first().click();
    await expect(page.locator(".workbench-draft-notice")).toHaveCount(0);
    // Remove the remaining file and send an ordinary text message.
    await page.locator(".draft-file-remove").first().click();
    await page.locator(".conversation-main textarea").last().fill("移除附件后恢复正常对话");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await fixture.hub.store.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE author_type='user' AND conversation_id=?", [fixture.conversation.id]))?.n).toBe(1);
    await expect(page.locator(".conversation-main").getByText("移除附件后恢复正常对话", { exact: true })).toBeVisible();
  } finally {
    await fixture.close();
  }
});

test("permanently deleting the original board auto-clears workbenchDraft both live and after reload", async ({ page }) => {
  const fixture = await startAnnotatedFixture(page);
  try {
    // Live deletion from the workbench tab menu.
    await panel(page).getByRole("tab", { name: "原图白板", exact: true }).click({ button: "right" });
    await page.getByRole("menu", { name: "标签选项", exact: true }).getByRole("button", { name: "删除这张白板", exact: true }).click();
    await panel(page).getByRole("button", { name: "删除白板", exact: true }).click();
    await expect(page.locator(".workbench-draft-notice")).toHaveCount(0);
    await page.locator(".conversation-main textarea").last().fill("删白板后仍可正常发送");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await fixture.hub.store.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE author_type='user' AND conversation_id=?", [fixture.conversation.id]))?.n).toBe(1);

    // Pre-existing broken draft after reload (board removed from IDB while workbench panel is closed).
    const created2 = await fixture.broker.request(fixture.actor, { requestId: "issue-755-board-2", operation: "whiteboard.create", payload: { title: "第二张白板" } });
    expect(created2).toMatchObject({ status: "applied", saved: true });
    const board2Id = (created2.result as { tabId: string }).tabId;
    await fixture.addAnnotationDraft();
    await panel(page).getByRole("button", { name: "返回聊天", exact: true }).click();
    // Simulate the board having been permanently removed from IDB in an earlier session.
    await page.evaluate(async (deletedId) => {
      for (const info of await indexedDB.databases()) {
        if (!info.name) continue;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open(info.name!);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        try {
          if (!db.objectStoreNames.contains("workbenchBoards")) continue;
          const tx = db.transaction(["workbenchBoards"], "readwrite");
          const store = tx.objectStore("workbenchBoards");
          const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
            const req = store.getAllKeys();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          for (const key of keys) {
            if (Array.isArray(key) && key[1] === deletedId) store.delete(key);
          }
          await new Promise<void>((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
        } finally {
          db.close();
        }
      }
    }, board2Id);

    await page.reload();
    await waitForClientOnline(page);
    await selectConversation(page, fixture.conversation.title);
    // Even without opening the workbench panel, the impossible draft clears automatically.
    await expect(page.locator(".workbench-draft-notice")).toHaveCount(0);
    await page.locator(".conversation-main textarea").last().fill("重载后自动解除卡死");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await fixture.hub.store.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE author_type='user' AND conversation_id=?", [fixture.conversation.id]))?.n).toBe(2);
  } finally {
    await fixture.close();
  }
});

test("closed workbench panel and closed board tab offer one-click reopen and cancel recovery", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  const fixture = await startAnnotatedFixture(page);
  try {
    // 1. Close the workbench panel: notice offers both 打开原白板 and 取消白板回填.
    await panel(page).getByRole("button", { name: "返回聊天", exact: true }).click();
    const notice = page.locator(".workbench-draft-notice");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("原白板当前未打开");
    const openOriginal = notice.getByRole("button", { name: "打开原白板", exact: true });
    const cancelLink = notice.getByRole("button", { name: "取消白板回填", exact: true });
    await expect(openOriginal).toBeVisible();
    await expect(cancelLink).toBeVisible();
    await page.screenshot({ path: info.outputPath("workbench-draft-recovery-desktop.png") });

    // Attempting to send while closed gives actionable feedback, never traps the user.
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(page.locator(".error-banner")).toContainText("打开原白板");

    // Clicking 打开原白板 restores the panel and clears the stale send alert.
    await openOriginal.click();
    await expect(panel(page)).toBeVisible();
    await expect(panel(page).getByRole("tab", { name: "原图白板", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".error-banner")).toHaveCount(0);

    // 2. Close the original board tab (content preserved in recently closed): 打开原白板 reopens it.
    await panel(page).getByRole("tab", { name: "原图白板", exact: true }).click({ button: "right" });
    await page.getByRole("menu", { name: "标签选项", exact: true }).getByRole("button", { name: "关闭标签", exact: true }).click();
    await expect(openOriginal).toBeVisible();
    await openOriginal.click();
    await expect(panel(page).getByRole("tab", { name: "原图白板", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(openOriginal).toHaveCount(0);

    // Sending now succeeds and binds to the original board.
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await fixture.hub.store.db.get<{ id: string }>("SELECT id FROM messages WHERE author_type='user' AND conversation_id=?", [fixture.conversation.id]))?.id).toBeTruthy();
    const firstSent = (await fixture.hub.store.db.get<{ id: string }>("SELECT id FROM messages WHERE author_type='user' AND conversation_id=?", [fixture.conversation.id]))!;
    expect(await fixture.broker.contextForMessage("owner", firstSent.id, fixture.conversation.id)).toMatchObject({
      target: { tabId: fixture.boardId },
      imageEdit: { boardId: fixture.boardId },
    });
    await expect(notice).toHaveCount(0);

    // 3. Cancel recovery: create another draft, close workbench, click 取消白板回填 -> ordinary send succeeds without workbench context.
    await fixture.addAnnotationDraft();
    await panel(page).getByRole("button", { name: "返回聊天", exact: true }).click();
    await expect(cancelLink).toBeVisible();
    await cancelLink.click();
    await expect(notice).toHaveCount(0);
    await page.locator(".conversation-main textarea").last().fill("已取消回填的普通消息");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await fixture.hub.store.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE author_type='user' AND conversation_id=?", [fixture.conversation.id]))?.n).toBe(2);
  } finally {
    await fixture.close();
  }
});

test("desktop single-image quote and quick whiteboard edit from thumbnail hover and ImageViewer", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  const env = await imageViewerFixture(page);
  try {
    const batchRow = page.locator(`[data-message-id="${env.batch.id}"]`);
    const secondTile = batchRow.locator(".attachment-image").filter({ has: page.getByRole("button", { name: "第二张", exact: true }) });
    await secondTile.hover();
    const quickBar = secondTile.locator(".image-quick-actions");
    await expect(quickBar).toHaveCSS("opacity", "1");
    await expect(quickBar.getByRole("button", { name: "引用图片", exact: true })).toBeVisible();
    await expect(quickBar.getByRole("button", { name: "白板编辑", exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("thumbnail-hover-actions-desktop.png") });

    // Quote ONLY image #2 from the 3-image Bot message via hover quick action.
    await quickBar.getByRole("button", { name: "引用图片", exact: true }).click();
    await expect(page.locator(".reply-preview")).toHaveCount(0);
    await expect(page.locator(".attachment-draft-file")).toHaveCount(1);
    await expect(page.locator(".attachment-draft-file")).toContainText("第二张.png");

    await page.locator(".conversation-main textarea").last().fill("只修改第二张图");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await env.hub.store.snapshot("owner", env.chat.id)).messages.filter(m => m.authorType === "user").length).toBe(1);
    const sent = (await env.hub.store.snapshot("owner", env.chat.id)).messages.find(m => m.authorType === "user")!;
    expect(sent.replyTo).toBeUndefined();
    const imageBlocks = sent.blocks.filter((b): b is Extract<typeof b, { type: "image" }> => b.type === "image");
    expect(imageBlocks).toHaveLength(1);
    expect(await readFile((await env.hub.attachments.download({ botId: "photo" }, imageBlocks[0]!.attachmentId)).path)).toEqual(env.originals[1]);

    // Open ImageViewer on image #1, navigate to image #2, inspect toolbar & quote image #2 from viewer.
    await batchRow.getByRole("button", { name: "第一张", exact: true }).click();
    const viewer = page.getByRole("dialog", { name: "图片预览", exact: true });
    await expect(viewer.locator("img")).toBeVisible();
    await viewer.getByRole("button", { name: "下一张", exact: true }).click();
    await expect(viewer.locator("img")).toHaveAttribute("alt", "第二张");
    await expect(viewer.getByRole("button", { name: "引用图片", exact: true })).toBeVisible();
    await expect(viewer.getByRole("button", { name: "白板编辑", exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("image-viewer-actions-desktop.png") });

    await viewer.getByRole("button", { name: "引用图片", exact: true }).click();
    await expect(viewer).toHaveCount(0);
    await expect(page.locator(".attachment-draft-file")).toHaveCount(1);
    await expect(page.locator(".attachment-draft-file")).toContainText("第二张.png");
    await page.locator(".draft-file-remove").first().click();

    // Quick whiteboard edit from thumbnail hover bar.
    await secondTile.hover();
    await quickBar.getByRole("button", { name: "白板编辑", exact: true }).click();
    await expect(panel(page)).toBeVisible();
    await expect(panel(page).locator(".workbench-canvas")).toHaveAttribute("data-board-revision", "1");
    await panel(page).getByRole("button", { name: "返回聊天", exact: true }).click();

    // Quick whiteboard edit from ImageViewer toolbar (and verify context menu items).
    await batchRow.getByRole("button", { name: "第一张", exact: true }).click();
    await expect(viewer.locator("img")).toBeVisible();
    await viewer.locator("img").click({ button: "right" });
    const viewerMenu = viewer.getByRole("menu", { name: "图片操作", exact: true });
    await expect(viewerMenu.getByRole("menuitem", { name: "引用图片", exact: true })).toBeVisible();
    await expect(viewerMenu.getByRole("menuitem", { name: "白板编辑", exact: true })).toBeVisible();
    await viewerMenu.getByRole("menuitem", { name: "白板编辑", exact: true }).click();
    await expect(viewer).toHaveCount(0);
    await expect(panel(page)).toBeVisible();
    await expect(panel(page).locator(".workbench-canvas")).toHaveAttribute("data-board-revision", "2");
  } finally {
    await page.close();
    await env.close();
  }
});

test("phone ImageViewer toolbar supports single-image quote and whiteboard edit without overflow", async ({ browser }, info) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  });
  const page = await context.newPage();
  const env = await imageViewerFixture(page);
  try {
    const batchRow = page.locator(`[data-message-id="${env.batch.id}"]`);
    // Touch/mobile hides desktop hover quick-action pills.
    await expect(batchRow.locator(".image-quick-actions")).toHaveCount(0);

    await batchRow.getByRole("button", { name: "第一张", exact: true }).tap();
    const viewer = page.getByRole("dialog", { name: "图片预览", exact: true });
    await expect(viewer.locator("img")).toBeVisible();
    const quoteBtn = viewer.getByRole("button", { name: "引用图片", exact: true });
    const editBtn = viewer.getByRole("button", { name: "白板编辑", exact: true });
    await expect(quoteBtn).toBeVisible();
    await expect(editBtn).toBeVisible();
    for (const btn of await viewer.locator("header button").all()) {
      const box = (await btn.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    await page.screenshot({ path: info.outputPath("image-viewer-actions-phone.png") });

    // Quote single image from phone viewer.
    await quoteBtn.tap();
    await expect(viewer).toHaveCount(0);
    await expect(page.locator(".attachment-draft-file")).toHaveCount(1);
    await expect(page.locator(".attachment-draft-file")).toContainText("第一张.png");

    // Reopen on second image and tap 白板编辑 on phone.
    await batchRow.getByRole("button", { name: "第二张", exact: true }).tap();
    await expect(viewer.locator("img")).toBeVisible();
    await editBtn.tap();
    await expect(viewer).toHaveCount(0);
    await expect(panel(page)).toBeVisible();
    await expect(panel(page).locator(".workbench-canvas")).toHaveAttribute("data-board-revision", "1");

    // Unsupported image (SVG) from phone viewer surfaces localized error inside the opened workbench panel.
    await panel(page).getByRole("button", { name: "返回聊天", exact: true }).tap();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#254eb2"/></svg>');
    const svgId = await env.hub.attachments.importForBot("photo", {
      conversationId: env.chat.id,
      name: "vector.svg",
      mime: "image/svg+xml",
      size: svg.length,
      sha256: createHash("sha256").update(svg).digest("hex"),
    }, svg);
    const svgMsg = await env.hub.store.publishBotMessage("photo", {
      conversationId: env.chat.id,
      blocks: [{ type: "image", attachmentId: svgId, title: "矢量图" }],
    });
    const svgRow = page.locator(`[data-message-id="${svgMsg.id}"]`);
    await expect(svgRow.getByRole("button", { name: "矢量图", exact: true })).toBeVisible();
    await svgRow.getByRole("button", { name: "矢量图", exact: true }).tap();
    await expect(viewer.locator("img")).toBeVisible();
    await editBtn.tap();
    await expect(viewer).toHaveCount(0);
    await expect(panel(page)).toBeVisible();
    const wbError = panel(page).locator(".workbench-error");
    await expect(wbError).toBeVisible();
    await expect(wbError).toContainText("支持 PNG、JPEG、WebP 和 GIF，单张图片不超过 16 MB。");
    await expect(wbError).not.toContainText("whiteboard_image_limit");
    await page.screenshot({ path: info.outputPath("workbench-image-error-phone.png") });
    await panel(page).getByRole("button", { name: "返回聊天", exact: true }).tap();
    await expect(svgRow.locator("small[role='alert']")).toContainText("支持 PNG、JPEG、WebP 和 GIF，单张图片不超过 16 MB。");
    await expect(svgRow.locator("small[role='alert']")).not.toContainText("whiteboard_image_limit");
  } finally {
    await context.close();
    await env.close();
  }
});

test("stale-layout second window preserves newer workbenchDraft on focus and recovers via conflict retry", async ({ context, page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  const fixture = await startAnnotatedFixture(page);
  const secondPage = await context.newPage();
  await secondPage.setViewportSize({ width: 1280, height: 820 });
  try {
    // Open second window with the same device/IDB and initialize its workbench controller on board #1.
    await secondPage.goto(fixture.hub.url);
    await waitForClientOnline(secondPage);
    await showDisconnectedBots(secondPage);
    await selectConversation(secondPage, fixture.conversation.title);
    await secondPage.getByRole("button", { name: "侧边栏", exact: true }).click();
    await expect(panel(secondPage)).toBeVisible();
    await expect(panel(secondPage).getByRole("tab", { name: "原图白板", exact: true })).toBeVisible();
    // Keep secondPage's workbench controller loaded with board #1, while closing its panel.
    await panel(secondPage).getByRole("button", { name: "返回聊天", exact: true }).click();

    // Window A creates a brand new board #2 (not broadcast to secondPage's layout) and annotates it.
    await page.bringToFront();
    await createFromStartPage(page, "白板");
    await expect(panel(page).locator(".workbench-pane-active .workbench-canvas")).not.toHaveAttribute("data-board-id", fixture.boardId);
    const board2Id = (await panel(page).locator(".workbench-pane-active .workbench-canvas").getAttribute("data-board-id"))!;
    expect(board2Id).toBeTruthy();
    expect(board2Id).not.toBe(fixture.boardId);
    await fixture.addAnnotationDraft();
    // Wait until Window A has finished persisting the new board #2 workbenchDraft to IDB.
    await expect(page.locator(".attachment-draft-file")).toHaveCount(4);
    await expect.poll(async () => page.evaluate(async (convId) => {
      for (const info of await indexedDB.databases()) {
        if (!info.name) continue;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open(info.name!);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        try {
          if (!db.objectStoreNames.contains("conversationDrafts")) continue;
          const stored = await new Promise<any>((resolve, reject) => {
            const req = db.transaction("conversationDrafts").objectStore("conversationDrafts").get(convId);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          if (stored?.workbench?.context?.target?.tabId) return stored.workbench.context.target.tabId as string;
        } finally {
          db.close();
        }
      }
      return undefined;
    }, fixture.conversation.id)).toBe(board2Id);

    // Bring Window B to front: useConversationDrafts reloads the draft for board #2 while Window B's
    // in-memory workbench layout still only knows board #1. Window B MUST NOT wipe Window A's valid draft.
    await secondPage.bringToFront();
    await secondPage.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(secondPage.locator(".attachment-draft-file")).toHaveCount(4);
    const noticeB = secondPage.locator(".workbench-draft-notice");
    await expect(noticeB).toBeVisible();
    const openOriginalB = noticeB.getByRole("button", { name: "打开原白板", exact: true });
    await expect(openOriginalB).toBeVisible();

    // Attempting to send from Window B must also verify IDB instead of clearing the valid draft.
    await secondPage.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(secondPage.locator(".error-banner")).toContainText("打开原白板");
    await expect(noticeB).toBeVisible();

    // Clicking 打开原白板 in Window B hits workbench_revision_conflict, adopts the newer layout, and retries cleanly.
    await openOriginalB.click();
    await expect(panel(secondPage)).toBeVisible();
    await expect(panel(secondPage).locator(`.workbench-pane-active .workbench-canvas[data-board-id="${board2Id}"]`)).toBeVisible();
    await expect(secondPage.locator(".error-banner")).toHaveCount(0);
    await expect(noticeB).toBeVisible();
    await expect(openOriginalB).toHaveCount(0);

    // Sending from Window B succeeds and binds to board #2.
    await secondPage.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await fixture.hub.store.db.get<{ id: string }>("SELECT id FROM messages WHERE author_type='user' AND conversation_id=?", [fixture.conversation.id]))?.id).toBeTruthy();
    const sent = (await fixture.hub.store.db.get<{ id: string }>("SELECT id FROM messages WHERE author_type='user' AND conversation_id=?", [fixture.conversation.id]))!;
    expect(await fixture.broker.contextForMessage("owner", sent.id, fixture.conversation.id)).toMatchObject({
      target: { tabId: board2Id },
      imageEdit: { boardId: board2Id },
    });
  } finally {
    await secondPage.close();
    await fixture.close();
  }
});

test("orphan IDB board item recovers via 打开原白板 without wiping workbenchDraft", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  const fixture = await startAnnotatedFixture(page);
  try {
    await panel(page).getByRole("button", { name: "返回聊天", exact: true }).click();
    // Remove boardId from workbenchLayouts (tabs & closed) while keeping the board document in workbenchBoards.
    await page.evaluate(async (orphanId) => {
      for (const info of await indexedDB.databases()) {
        if (!info.name) continue;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open(info.name!);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        try {
          if (!db.objectStoreNames.contains("workbenchLayouts")) continue;
          const tx = db.transaction(["workbenchLayouts"], "readwrite");
          const store = tx.objectStore("workbenchLayouts");
          const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
            const req = store.getAllKeys();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          for (const key of keys) {
            const layout = await new Promise<any>((resolve, reject) => {
              const req = store.get(key);
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            });
            if (!layout) continue;
            layout.tabs = (layout.tabs ?? []).filter((tab: { id: string }) => tab.id !== orphanId);
            layout.closed = (layout.closed ?? []).filter((tab: { id: string }) => tab.id !== orphanId);
            layout.visible = (layout.visible ?? []).filter((id: string) => id !== orphanId);
            if (layout.active === orphanId) layout.active = layout.visible[0] ?? null;
            store.put(layout, key);
          }
          await new Promise<void>((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
        } finally {
          db.close();
        }
      }
    }, fixture.boardId);

    await page.reload();
    await waitForClientOnline(page);
    await selectConversation(page, fixture.conversation.title);
    const notice = page.locator(".workbench-draft-notice");
    await expect(notice).toBeVisible();
    const openOriginal = notice.getByRole("button", { name: "打开原白板", exact: true });
    await expect(openOriginal).toBeVisible();

    // Clicking 打开原白板 opens workbench (controller.ready=true with missing tab reference) and restores via openLibraryFile.
    await openOriginal.click();
    await expect(panel(page)).toBeVisible();
    await expect(panel(page).locator(`.workbench-canvas[data-board-id="${fixture.boardId}"]`)).toBeVisible();
    await expect(notice).toBeVisible();
    await expect(openOriginal).toHaveCount(0);

    // Sending succeeds and binds to the restored orphan board.
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await fixture.hub.store.db.get<{ id: string }>("SELECT id FROM messages WHERE author_type='user' AND conversation_id=?", [fixture.conversation.id]))?.id).toBeTruthy();
    const sent = (await fixture.hub.store.db.get<{ id: string }>("SELECT id FROM messages WHERE author_type='user' AND conversation_id=?", [fixture.conversation.id]))!;
    expect(await fixture.broker.contextForMessage("owner", sent.id, fixture.conversation.id)).toMatchObject({
      target: { tabId: fixture.boardId },
      imageEdit: { boardId: fixture.boardId },
    });
  } finally {
    await fixture.close();
  }
});

test("revoked read-only device does not mutate stale workbenchDraft or enable notice actions", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  const fixture = await startAnnotatedFixture(page);
  try {
    await panel(page).getByRole("button", { name: "返回聊天", exact: true }).click();
    // Delete the board document from IDB so the draft is stale once reloaded under a revoked identity.
    await page.evaluate(async (deletedId) => {
      for (const info of await indexedDB.databases()) {
        if (!info.name) continue;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open(info.name!);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        try {
          if (!db.objectStoreNames.contains("workbenchBoards")) continue;
          const tx = db.transaction(["workbenchBoards"], "readwrite");
          const store = tx.objectStore("workbenchBoards");
          const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
            const req = store.getAllKeys();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          for (const key of keys) {
            if (Array.isArray(key) && key[1] === deletedId) store.delete(key);
          }
          await new Promise<void>((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
        } finally {
          db.close();
        }
      }
    }, fixture.boardId);

    const device = (await fixture.hub.store.devices("owner")).find(item => item.id !== "pairing_fixture_owner")!;
    await fixture.hub.auth.revoke(device.id, "local-owner");
    await expect(page.locator(".error-banner")).toContainText("此设备已被吊销，请重新配对", { timeout: 7000 });
    await page.waitForFunction(async (databaseName) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(databaseName);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        return await new Promise<boolean>((resolve, reject) => {
          const req = db.transaction("settings").objectStore("settings").get("revokedIdentity");
          req.onsuccess = () => resolve(typeof req.result === "string");
          req.onerror = () => reject(req.error);
        });
      } finally {
        db.close();
      }
    }, await singleHostCacheName(page));

    await page.reload();
    await expect(page.locator(".error-banner")).toContainText("此设备已被吊销，请重新配对");
    await selectConversation(page, fixture.conversation.title);
    const notice = page.locator(".workbench-draft-notice");
    await expect(notice).toBeVisible();
    // Auto-clear must not run while connection.isReadOnly -> no draft_identity_revoked alert.
    await expect(page.locator(".draft-save-error")).toHaveCount(0);
    // Notice actions are disabled / omitted in read-only mode.
    await expect(notice.getByRole("button", { name: "打开原白板", exact: true })).toHaveCount(0);
    await expect(notice.getByRole("button", { name: "取消白板回填", exact: true })).toBeDisabled();
  } finally {
    await fixture.close();
  }
});
