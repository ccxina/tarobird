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
          { op: "add", id: "fixed_wh", type: "text", x: 260, y: 320, width: 130, height: 160, text: "显式宽高下添加的长中文文本也必须按一百三十像素宽度自动折行", fontSize: 16, fontFamily: 5 },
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
    expect(beforeById("fixed_wh").autoResize).toBe(false);
    expect(Number(beforeById("fixed_wh").width)).toBe(130);
    expect(String(beforeById("fixed_wh").text)).toContain("\n");
    expect(beforeById("fixed_wh").originalText).toBe("显式宽高下添加的长中文文本也必须按一百三十像素宽度自动折行");

    const longSingleText = "A much longer single-line heading that must never clip its trailing characters";
    const threeLineCjk = "第一行：主路径与状态机完整边界\n第二行：多行中文排版与字号放大后的行高\n第三行：在 80% 缩放下最后一个字也完整可见";
    const longWrappedText = "这是一段用于验证显式指定宽度的文本元素在补丁更新后依然保持原有宽度并自动换行显示全部内容";
    const updatedFixedWhText = "显式宽高文本更新为更长内容且同时传入高度一百八十像素时依然保持折行并完整保留原文";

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
          { op: "update", id: "fixed_wh", changes: { text: updatedFixedWhText, height: 180 } },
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

      expect(byId("fixed_wh").autoResize).toBe(false);
      expect(Number(byId("fixed_wh").width)).toBe(130);
      expect(Number(byId("fixed_wh").height)).toBeGreaterThanOrEqual(180);
      expect(String(byId("fixed_wh").text)).toContain("\n");
      expect(byId("fixed_wh").originalText).toBe(updatedFixedWhText);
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

test("bound shape and arrow labels resize containers, wrap on arrows, and respect locked containers (#337)", async ({ page }) => {
  const f = await startFixture(page);
  try {
    const created = await f.command({ requestId: "wb-bound-create", operation: "whiteboard.create", payload: { title: "导入前白板" } });
    expect(created).toMatchObject({ status: "applied", saved: true });
    await expect(panel(page).locator(".workbench-canvas[data-board-saved='true']")).toBeVisible();

    const importedScene = {
      type: "excalidraw",
      version: 2,
      elements: [
        {
          id: "card_rect", type: "rectangle", x: 40, y: 40, width: 150, height: 40, angle: 0,
          strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid",
          roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1, versionNonce: 1,
          isDeleted: false, boundElements: [{ id: "card_label", type: "text" }], updated: 1, link: null, locked: false,
        },
        {
          id: "card_label", type: "text", x: 85, y: 50, width: 60, height: 20, angle: 0,
          strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid",
          roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 2, version: 1, versionNonce: 2,
          isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
          text: "短标签", originalText: "短标签", fontSize: 16, fontFamily: 5, textAlign: "center", verticalAlign: "middle",
          containerId: "card_rect", autoResize: true, lineHeight: 1.25,
        },
        {
          id: "locked_rect", type: "rectangle", x: 40, y: 200, width: 150, height: 40, angle: 0,
          strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid",
          roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 3, version: 1, versionNonce: 3,
          isDeleted: false, boundElements: [{ id: "locked_label", type: "text" }], updated: 1, link: null, locked: true,
        },
        {
          id: "locked_label", type: "text", x: 85, y: 210, width: 60, height: 20, angle: 0,
          strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid",
          roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 4, version: 1, versionNonce: 4,
          isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
          text: "已锁定", originalText: "已锁定", fontSize: 16, fontFamily: 5, textAlign: "center", verticalAlign: "middle",
          containerId: "locked_rect", autoResize: true, lineHeight: 1.25,
        },
        {
          id: "conn_arrow", type: "arrow", x: 225, y: 120, width: 149, height: 0, angle: 0,
          strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid",
          roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: { type: 2 }, seed: 5, version: 1, versionNonce: 5,
          isDeleted: false, boundElements: [{ id: "arrow_label", type: "text" }], updated: 1, link: null, locked: false,
          points: [[0, 0], [149, 0]], lastCommittedPoint: null, startBinding: null, endBinding: null, startArrowhead: null, endArrowhead: "arrow",
        },
        {
          id: "arrow_label", type: "text", x: 276, y: 108, width: 48, height: 25, angle: 0,
          strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid",
          roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 6, version: 1, versionNonce: 6,
          isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
          text: "短标", originalText: "短标", fontSize: 20, fontFamily: 5, textAlign: "center", verticalAlign: "middle",
          containerId: "conn_arrow", autoResize: true, lineHeight: 1.25,
        },
      ],
      appState: {},
      files: {},
    };

    const fileInput = panel(page).locator(".workbench-canvas input[type='file']");
    await fileInput.setInputFiles({
      name: "bound-labels.excalidraw",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(importedScene), "utf8"),
    });

    await expect.poll(async () => {
      const list = await f.command({ requestId: `list-${Date.now()}`, operation: "tabs.list" });
      const tabs = (list.result as { tabs: Array<{ id: string; title: string }> }).tabs;
      return tabs.find(tab => tab.title === "bound-labels")?.id ?? "";
    }).not.toBe("");

    const listed = await f.command({ requestId: "list-imported", operation: "tabs.list" });
    const importedTab = (listed.result as { tabs: Array<{ id: string; title: string }> }).tabs.find(tab => tab.title === "bound-labels")!;
    const target = { ...listed.target, tabId: importedTab.id };
    await expect(panel(page).locator(`.workbench-canvas[data-board-id='${importedTab.id}'][data-board-saved='true']`)).toBeVisible();

    const readBefore = await f.command({ requestId: "bound-read-0", operation: "whiteboard.read", target });
    const patched = await f.command({
      requestId: "bound-patch-1",
      operation: "whiteboard.patch",
      target,
      expectedRevision: readBefore.revision,
      payload: {
        ops: [
          { op: "update", id: "card_label", changes: { text: "第一行标签\n第二行标签\n第三行标签\n第四行标签" } },
          { op: "update", id: "arrow_label", changes: { text: "A very long bound arrow label that must wrap within Excalidraw arrow bounds instead of expanding single line" } },
        ],
      },
    });
    expect(patched).toMatchObject({ status: "applied", saved: true });

    const readAfter = await f.command({ requestId: "bound-read-1", operation: "whiteboard.read", target });
    const els = (readAfter.result as { scene: { elements: Record<string, unknown>[] } }).scene.elements;
    const byId = (id: string) => els.find(el => el.id === id)!;

    // 150x40 rectangle expands vertically to contain the 4-line bound label without overflow.
    const rect = byId("card_rect");
    const cardLabel = byId("card_label");
    expect(Number(rect.width)).toBe(150);
    expect(Number(rect.height)).toBeGreaterThanOrEqual(85);
    expect(Number(cardLabel.y)).toBeGreaterThanOrEqual(Number(rect.y));
    expect(Number(cardLabel.y) + Number(cardLabel.height)).toBeLessThanOrEqual(Number(rect.y) + Number(rect.height));

    // 149px arrow bound label wraps within Excalidraw's native arrow bound width (~220px for 20px font) and stays centered on midpoint x=299.5.
    const arrowLabel = byId("arrow_label");
    expect(arrowLabel.containerId).toBe("conn_arrow");
    expect(String(arrowLabel.text)).toContain("\n");
    expect(Number(arrowLabel.width)).toBeLessThanOrEqual(235);
    expect(Math.abs((Number(arrowLabel.x) + Number(arrowLabel.width) / 2) - (225 + 149 / 2))).toBeLessThanOrEqual(5);

    // Editing a bound label whose container is locked is rejected without mutating container or label.
    const lockedAttempt = await f.command({
      requestId: "bound-locked-reject",
      operation: "whiteboard.patch",
      target,
      expectedRevision: readAfter.revision,
      payload: { ops: [{ op: "update", id: "locked_label", changes: { text: "第一行\n第二行\n第三行\n第四行" } }] },
    });
    expect(lockedAttempt).toMatchObject({ status: "not_executed", error: "whiteboard_element_locked" });
    const readLocked = await f.command({ requestId: "bound-read-2", operation: "whiteboard.read", target });
    const lockedEls = (readLocked.result as { scene: { elements: Record<string, unknown>[] } }).scene.elements;
    expect(Number(lockedEls.find(el => el.id === "locked_rect")!.height)).toBe(40);
    expect(lockedEls.find(el => el.id === "locked_label")!.text).toBe("已锁定");
  } finally {
    await f.close();
  }
});

test("cold-start unloaded font waits before measuring and font load failure fails closed (#337)", async ({ page }) => {
  let releaseVirgil!: () => void;
  let virgilRequested = false;
  const virgilGate = new Promise<void>(resolve => { releaseVirgil = resolve; });

  await page.route("**/excalidraw/0.18.1/**/*Virgil*", async route => {
    virgilRequested = true;
    await virgilGate;
    await route.continue();
  });
  await page.route("**/excalidraw/0.18.1/**/*Cascadia*", async route => {
    await route.abort("failed");
  });

  const f = await startFixture(page);
  try {
    const created = await f.command({ requestId: "wb-font-create", operation: "whiteboard.create", payload: { title: "字体冷启动验收" } });
    expect(created).toMatchObject({ status: "applied", saved: true });
    const tabId = (created.result as { tabId: string }).tabId;
    const target = { ...created.target, tabId };
    await expect(panel(page).locator(".workbench-canvas[data-board-saved='true']")).toBeVisible();

    const read0 = await f.command({ requestId: "wb-font-read-0", operation: "whiteboard.read", target });
    const sample = "Cold-start font measurement fidelity";
    const seed = await f.command({
      requestId: "wb-font-seed",
      operation: "whiteboard.patch",
      target,
      expectedRevision: read0.revision,
      payload: { ops: [{ op: "add", id: "heading", type: "text", x: 40, y: 40, text: sample, fontSize: 32, fontFamily: 5 }] },
    });
    expect(seed).toMatchObject({ status: "applied", saved: true });

    // Confirm Virgil has not been loaded yet before patching fontFamily -> 1.
    const virgilStatusBefore = await page.evaluate(() =>
      Array.from(document.fonts)
        .filter(face => face.family.replace(/^["']|["']$/g, "") === "Virgil")
        .map(face => face.status),
    );
    expect(virgilStatusBefore.length).toBeGreaterThan(0);
    expect(virgilStatusBefore.every(status => status === "unloaded")).toBe(true);

    // Start patch to Virgil while Virgil asset is held; release it after request arrives.
    const patchPromise = f.command({
      requestId: "wb-font-virgil",
      operation: "whiteboard.patch",
      target,
      expectedRevision: seed.revision,
      payload: { ops: [{ op: "update", id: "heading", changes: { fontFamily: 1 } }] },
    });
    await expect.poll(() => virgilRequested).toBe(true);
    releaseVirgil();
    const virgilResult = await patchPromise;
    expect(virgilResult).toMatchObject({ status: "applied", saved: true });

    // Add a fresh reference element now that Virgil is loaded and assert identical width (no fallback drift).
    const refAdd = await f.command({
      requestId: "wb-font-ref",
      operation: "whiteboard.patch",
      target,
      expectedRevision: virgilResult.revision,
      payload: { ops: [{ op: "add", id: "ref_heading", type: "text", x: 40, y: 120, text: sample, fontSize: 32, fontFamily: 1 }] },
    });
    expect(refAdd).toMatchObject({ status: "applied", saved: true });
    const read1 = await f.command({ requestId: "wb-font-read-1", operation: "whiteboard.read", target });
    const els1 = (read1.result as { scene: { elements: Record<string, unknown>[] } }).scene.elements;
    const headingW = Number(els1.find(el => el.id === "heading")!.width);
    const refW = Number(els1.find(el => el.id === "ref_heading")!.width);
    expect(Math.abs(headingW - refW)).toBeLessThanOrEqual(1);

    // Aborted Cascadia font must fail closed instead of saving fallback-measured bounds.
    let cascadiaBlocked = true;
    await page.unroute("**/excalidraw/0.18.1/**/*Cascadia*");
    await page.route("**/excalidraw/0.18.1/**/*Cascadia*", async route => {
      if (cascadiaBlocked) await route.abort("failed");
      else await route.continue();
    });
    const cascadiaFail = await f.command({
      requestId: "wb-font-cascadia-fail",
      operation: "whiteboard.patch",
      target,
      expectedRevision: read1.revision,
      payload: { ops: [{ op: "update", id: "heading", changes: { fontFamily: 3 } }] },
    });
    expect(cascadiaFail).toMatchObject({ status: "not_executed", error: "whiteboard_font_load_failed", revision: read1.revision });
    const read2 = await f.command({ requestId: "wb-font-read-2", operation: "whiteboard.read", target });
    const headingAfterFail = (read2.result as { scene: { elements: Record<string, unknown>[] } }).scene.elements.find(el => el.id === "heading")!;
    expect(headingAfterFail.fontFamily).toBe(1);
    expect(Number(headingAfterFail.width)).toBe(headingW);

    // Once the font asset recovers, retrying with a new requestId succeeds without reloading the page.
    cascadiaBlocked = false;
    const cascadiaRecover = await f.command({
      requestId: "wb-font-cascadia-recover",
      operation: "whiteboard.patch",
      target,
      expectedRevision: read1.revision,
      payload: { ops: [{ op: "update", id: "heading", changes: { fontFamily: 3 } }] },
    });
    expect(cascadiaRecover).toMatchObject({ status: "applied", saved: true });
    const refCascadia = await f.command({
      requestId: "wb-font-cascadia-ref",
      operation: "whiteboard.patch",
      target,
      expectedRevision: cascadiaRecover.revision,
      payload: { ops: [{ op: "add", id: "ref_cascadia", type: "text", x: 40, y: 200, text: sample, fontSize: 32, fontFamily: 3 }] },
    });
    expect(refCascadia).toMatchObject({ status: "applied", saved: true });
    const read3 = await f.command({ requestId: "wb-font-read-3", operation: "whiteboard.read", target });
    const els3 = (read3.result as { scene: { elements: Record<string, unknown>[] } }).scene.elements;
    expect(els3.find(el => el.id === "heading")!.fontFamily).toBe(3);
    expect(Math.abs(Number(els3.find(el => el.id === "heading")!.width) - Number(els3.find(el => el.id === "ref_cascadia")!.width))).toBeLessThanOrEqual(1);
  } finally {
    await f.close();
  }
});

test("fixed-width center/right anchors stay aligned and single wide glyphs expand instead of clipping (#337)", async ({ page }) => {
  const f = await startFixture(page);
  try {
    const created = await f.command({ requestId: "wb-align-create", operation: "whiteboard.create", payload: { title: "对齐与最小宽度验收" } });
    expect(created).toMatchObject({ status: "applied", saved: true });
    const tabId = (created.result as { tabId: string }).tabId;
    const target = { ...created.target, tabId };
    await expect(panel(page).locator(".workbench-canvas[data-board-saved='true']")).toBeVisible();

    const r0 = await f.command({ requestId: "wb-align-r0", operation: "whiteboard.read", target });
    const longCjk = "这是一段用于验证居中与右对齐固定宽度锚点不偏移且不重叠的中文标签";
    const added = await f.command({
      requestId: "wb-align-add",
      operation: "whiteboard.patch",
      target,
      expectedRevision: r0.revision,
      payload: {
        ops: [
          { op: "add", id: "center_fixed", type: "text", x: 300, y: 80, width: 130, textAlign: "center", text: longCjk, fontSize: 16, fontFamily: 5 },
          { op: "add", id: "right_fixed", type: "text", x: 550, y: 80, width: 130, textAlign: "right", text: longCjk, fontSize: 16, fontFamily: 5 },
          { op: "add", id: "center_auto", type: "text", x: 550, y: 260, textAlign: "center", text: "居中标题", fontSize: 18, fontFamily: 5 },
          { op: "add", id: "wide_glyph", type: "text", x: 60, y: 360, width: 30, text: "标", fontSize: 96, fontFamily: 5 },
          { op: "add", id: "zero_glyph", type: "text", x: 180, y: 360, width: 0, text: "标", fontSize: 96, fontFamily: 5 },
          { op: "add", id: "wide_glyph_ref", type: "text", x: 300, y: 360, text: "标", fontSize: 96, fontFamily: 5 },
        ],
      },
    });
    expect(added).toMatchObject({ status: "applied", saved: true });

    const r1 = await f.command({ requestId: "wb-align-r1", operation: "whiteboard.read", target });
    const els1 = (r1.result as { scene: { elements: Record<string, unknown>[] } }).scene.elements;
    const byId1 = (id: string) => els1.find(el => el.id === id)!;

    // Centered fixed-width stays centered at x=300 (left=235, width=130); right-aligned stays anchored at x=550 (left=420, width=130) with zero overlap.
    expect(Number(byId1("center_fixed").width)).toBe(130);
    expect(Number(byId1("center_fixed").x) + Number(byId1("center_fixed").width) / 2).toBeCloseTo(300, 1);
    expect(Number(byId1("right_fixed").width)).toBe(130);
    expect(Number(byId1("right_fixed").x) + Number(byId1("right_fixed").width)).toBeCloseTo(550, 1);
    expect(Number(byId1("center_fixed").x) + Number(byId1("center_fixed").width)).toBeLessThan(Number(byId1("right_fixed").x));

    // Single wide glyph requested at width=30 or width=0 expands to fit the natural 96px glyph width without right-edge clipping.
    expect(Number(byId1("wide_glyph").width)).toBeGreaterThanOrEqual(Number(byId1("wide_glyph_ref").width) - 1);
    expect(Number(byId1("zero_glyph").width)).toBeGreaterThanOrEqual(Number(byId1("wide_glyph_ref").width) - 1);

    // Updating an auto-resizing centered label to fixed width without x preserves its center at x=550,
    // and updating an existing glyph to width=0 also expands to the natural renderable glyph width.
    const updated = await f.command({
      requestId: "wb-align-update",
      operation: "whiteboard.patch",
      target,
      expectedRevision: r1.revision,
      payload: {
        ops: [
          { op: "update", id: "center_auto", changes: { width: 130, text: longCjk } },
          { op: "update", id: "wide_glyph_ref", changes: { width: 0 } },
        ],
      },
    });
    expect(updated).toMatchObject({ status: "applied", saved: true });
    const r2 = await f.command({ requestId: "wb-align-r2", operation: "whiteboard.read", target });
    const els2 = (r2.result as { scene: { elements: Record<string, unknown>[] } }).scene.elements;
    const centerAuto = els2.find(el => el.id === "center_auto")!;
    const updatedZero = els2.find(el => el.id === "wide_glyph_ref")!;
    expect(Number(centerAuto.width)).toBe(130);
    expect(Number(centerAuto.x) + Number(centerAuto.width) / 2).toBeCloseTo(550, 1);
    expect(Number(updatedZero.width)).toBeGreaterThanOrEqual(Number(byId1("wide_glyph_ref").width) - 1);
  } finally {
    await f.close();
  }
});
