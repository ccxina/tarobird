import { workbenchContentTargets } from "./fixtures/workbench-targets.js";
import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HubServer } from "../../src/hub/server.js";
import type { WorkbenchBroker } from "../../src/hub/workbench.js";
import type { WorkbenchRequest } from "../../src/client-protocol/workbench.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });

const panel = (page: Page) => page.getByRole("complementary", { name: "工作台", exact: true });

async function startFixture(page: Page) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "workbench-text-bounds-"));
  const hub = await HubServer.start({ stateDir: dir, clientDir: fileURLToPath(new URL("../dist", import.meta.url)) });
  await hub.profile.update({ name: "演示主机", revision: (await hub.profile.read()).revision });
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','白板助手','fixture')");
  const conversation = await hub.store.createConversation("owner", ["alpha"], "白板文本边界", "wb_text_bounds");
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await waitForClientOnline(page);
  await showDisconnectedBots(page);
  await selectConversation(page, conversation.title);

  const broker = (hub as unknown as { workbench: WorkbenchBroker }).workbench;
  const actor = { userId: "owner", conversationId: conversation.id, validate: async () => undefined };
  await page.getByRole("button", { name: "工作台", exact: true }).click();
  await expect(panel(page)).toBeVisible();
  await expect.poll(async () => (await workbenchContentTargets(broker, actor)).length).toBe(1);

  return {
    hub,
    conversation,
    command: (request: WorkbenchRequest) => broker.request(actor, request),
    close: async () => { await page.close({ runBeforeUnload: false }); await hub.close(); await rm(dir, { recursive: true, force: true }); },
  };
}

test("whiteboard text patches re-measure auto-resizing bounds, keep fixed wrapping, and persist across reopen at 80% zoom (#337)", async ({ page }, info) => {
  const f = await startFixture(page);
  try {
    const created = await f.command({ requestId: "wb-create", operation: "whiteboard.create", payload: { title: "文本尺寸验收" } });
    expect(created).toMatchObject({ status: "applied", saved: true });
    const tabId = (created.result as { tabId: string }).tabId;
    const target = { ...created.target, tabId };
    await expect(panel(page).locator(".workbench-canvas[data-board-saved='true']")).toBeVisible();

    const initialRead = await f.command({ requestId: "wb-read-0", operation: "whiteboard.read", target });
    expect(initialRead.status).toBe("success");

    // Seed initial short auto-resizing text elements and an explicitly sized wrapped text element.
    const seed = await f.command({
      requestId: "wb-seed",
      operation: "whiteboard.patch",
      target,
      expectedRevision: initialRead.revision,
      payload: {
        ops: [
          { op: "add", id: "single", type: "text", x: 40, y: 40, text: "Label", fontSize: 16, fontFamily: 5 },
          { op: "add", id: "cjk", type: "text", x: 40, y: 110, text: "第一行\n第二行", fontSize: 14, fontFamily: 5 },
          { op: "add", id: "font_grow", type: "text", x: 40, y: 240, text: "字号放大后不应裁切末尾文字", fontSize: 12, fontFamily: 5 },
          { op: "add", id: "wrapped", type: "text", x: 40, y: 320, width: 160, text: "固定宽度文本框", fontSize: 16, fontFamily: 5 },
        ],
      },
    });
    expect(seed).toMatchObject({ status: "applied", saved: true });

    const beforeRead = await f.command({ requestId: "wb-read-1", operation: "whiteboard.read", target });
    const beforeEls = (beforeRead.result as { scene: { elements: Record<string, unknown>[] } }).scene.elements;
    const beforeById = (id: string) => beforeEls.find(el => el.id === id)!;
    const beforeSingleW = Number(beforeById("single").width);
    const beforeCjkW = Number(beforeById("cjk").width);
    const beforeCjkH = Number(beforeById("cjk").height);
    const beforeGrowW = Number(beforeById("font_grow").width);
    expect(beforeById("wrapped").autoResize).toBe(false);
    expect(Number(beforeById("wrapped").width)).toBe(160);

    const longSingleText = "A much longer single-line heading that must never clip its trailing characters";
    const threeLineCjk = "第一行：主路径与状态机完整边界\n第二行：多行中文排版与字号放大后的行高\n第三行：在 80% 缩放下最后一个字也完整可见";
    const longWrappedText = "这是一段用于验证显式指定宽度的文本元素在补丁更新后依然保持原有宽度并自动换行显示全部内容";

    // Patch content / fontSize / fontFamily without supplying width or height, plus add fresh reference elements.
    const patched = await f.command({
      requestId: "wb-patch",
      operation: "whiteboard.patch",
      target,
      expectedRevision: beforeRead.revision,
      payload: {
        ops: [
          { op: "update", id: "single", changes: { text: longSingleText } },
          { op: "update", id: "cjk", changes: { text: threeLineCjk, fontSize: 18, fontFamily: 6 } },
          { op: "update", id: "font_grow", changes: { fontSize: 22 } },
          { op: "update", id: "wrapped", changes: { text: longWrappedText } },
          { op: "add", id: "ref_single", type: "text", x: 40, y: 500, text: longSingleText, fontSize: 16, fontFamily: 5 },
          { op: "add", id: "ref_cjk", type: "text", x: 40, y: 560, text: threeLineCjk, fontSize: 18, fontFamily: 6 },
          { op: "add", id: "ref_font_grow", type: "text", x: 40, y: 690, text: "字号放大后不应裁切末尾文字", fontSize: 22, fontFamily: 5 },
        ],
      },
    });
    expect(patched).toMatchObject({ status: "applied", saved: true });

    const checkBounds = (elements: Record<string, unknown>[]) => {
      const byId = (id: string) => elements.find(el => el.id === id)!;
      expect(Number(byId("single").width)).toBeGreaterThan(beforeSingleW * 3);
      expect(Math.abs(Number(byId("single").width) - Number(byId("ref_single").width))).toBeLessThanOrEqual(1);
      expect(Math.abs(Number(byId("single").height) - Number(byId("ref_single").height))).toBeLessThanOrEqual(1);
      expect(byId("single").autoResize).toBe(true);

      expect(Number(byId("cjk").width)).toBeGreaterThan(beforeCjkW * 2);
      expect(Number(byId("cjk").height)).toBeGreaterThan(beforeCjkH * 1.5);
      expect(Math.abs(Number(byId("cjk").width) - Number(byId("ref_cjk").width))).toBeLessThanOrEqual(1);
      expect(Math.abs(Number(byId("cjk").height) - Number(byId("ref_cjk").height))).toBeLessThanOrEqual(1);
      expect(byId("cjk").autoResize).toBe(true);

      expect(Number(byId("font_grow").width)).toBeGreaterThan(beforeGrowW * 1.5);
      expect(Math.abs(Number(byId("font_grow").width) - Number(byId("ref_font_grow").width))).toBeLessThanOrEqual(1);
      expect(Math.abs(Number(byId("font_grow").height) - Number(byId("ref_font_grow").height))).toBeLessThanOrEqual(1);
      expect(byId("font_grow").autoResize).toBe(true);

      expect(byId("wrapped").autoResize).toBe(false);
      expect(Number(byId("wrapped").width)).toBe(160);
      expect(String(byId("wrapped").text)).toContain("\n");
      expect(byId("wrapped").originalText).toBe(longWrappedText);
      expect(Number(byId("wrapped").height)).toBeGreaterThan(60);
    };

    const afterRead = await f.command({ requestId: "wb-read-2", operation: "whiteboard.read", target });
    checkBounds((afterRead.result as { scene: { elements: Record<string, unknown>[] } }).scene.elements);

    // Undo restores previous bounds; redo re-applies measured bounds.
    const undone = await f.command({ requestId: "wb-undo", operation: "whiteboard.undo", target, expectedRevision: afterRead.revision });
    expect(undone).toMatchObject({ status: "applied", saved: true });
    const afterUndo = await f.command({ requestId: "wb-read-undo", operation: "whiteboard.read", target });
    const undoSingle = (afterUndo.result as { scene: { elements: Record<string, unknown>[] } }).scene.elements.find(el => el.id === "single")!;
    expect(Number(undoSingle.width)).toBeCloseTo(beforeSingleW, 1);

    const redone = await f.command({ requestId: "wb-redo", operation: "whiteboard.redo", target, expectedRevision: afterUndo.revision });
    expect(redone).toMatchObject({ status: "applied", saved: true });

    // Expand Workbench to full width so Excalidraw's zoom controls and full canvas are visible at 80% zoom.
    await panel(page).getByRole("button", { name: "展开到主区", exact: true }).click();
    const zoomOut = panel(page).locator("button[data-testid='zoom-out-button'], button[aria-label*='缩小'], button[aria-label*='Zoom out']").first();
    await expect(zoomOut).toBeVisible();
    await zoomOut.click();
    await zoomOut.click();
    await expect(panel(page).locator("button.reset-zoom-button, button[aria-label*='重置缩放'], button[aria-label*='Reset zoom']").first()).toContainText("80%");
    await page.screenshot({ path: info.outputPath("whiteboard-text-80pct.png"), animations: "disabled" });

    // Reload the app and reopen the board: saved bounds persist identically.
    await page.reload();
    await waitForClientOnline(page);
    await selectConversation(page, f.conversation.title);
    await page.getByRole("button", { name: "工作台", exact: true }).click();
    await expect(panel(page).locator(".workbench-canvas[data-board-saved='true']")).toBeVisible();
    const reopenedTarget = { ...(await f.command({ requestId: "wb-list-after", operation: "tabs.list" })).target, tabId };
    const reopenedRead = await f.command({ requestId: "wb-read-reopened", operation: "whiteboard.read", target: reopenedTarget });
    expect(reopenedRead.status).toBe("success");
    checkBounds((reopenedRead.result as { scene: { elements: Record<string, unknown>[] } }).scene.elements);
  } finally {
    await f.close();
  }
});
