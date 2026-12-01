import { workbenchContentTargets } from "./fixtures/workbench-targets.js";
import { test, expect, type Page } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
  const dir = await mkdtemp(path.join(os.tmpdir(), "workbench-live-repaint-"));
  const hub = await HubServer.start({ stateDir: dir, clientDir: fileURLToPath(new URL("../dist", import.meta.url)) });
  await hub.profile.update({ name: "演示主机", revision: (await hub.profile.read()).revision });
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','白板助手','fixture')");
  const conversation = await hub.store.createConversation("owner", ["alpha"], "白板重绘调查", "wb_repaint");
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

/** Capture pixel summary + hash of the live Excalidraw static canvas for a board (NO user interaction). */
async function snapshotStaticCanvas(page: Page, boardId: string) {
  return page.evaluate(id => {
    const root = document.querySelector(`.workbench-canvas[data-board-id="${id}"]`);
    const canvas = root?.querySelector<HTMLCanvasElement>("canvas.excalidraw__canvas.static")
      ?? root?.querySelector<HTMLCanvasElement>("canvas");
    if (!canvas) return { found: false as const };
    const w = canvas.width, h = canvas.height;
    const rect = canvas.getBoundingClientRect();
    if (w === 0 || h === 0) return { found: true as const, width: w, height: h, rectW: rect.width, rectH: rect.height, nonWhite: 0, hash: "0x0" };
    const ctx = canvas.getContext("2d");
    if (!ctx) return { found: false as const };
    const data = ctx.getImageData(0, 0, w, h).data;
    let nonWhite = 0;
    let h1 = 2166136261 >>> 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!, a = data[i + 3]!;
      if (a > 0 && (r < 245 || g < 245 || b < 245)) {
        nonWhite++;
        h1 = Math.imul(h1 ^ ((i >>> 2) & 0xffff) ^ (r << 16) ^ (g << 8) ^ b, 16777619) >>> 0;
      }
    }
    return {
      found: true as const,
      width: w,
      height: h,
      rectW: Math.round(rect.width),
      rectH: Math.round(rect.height),
      nonWhite,
      hash: `0x${h1.toString(16)}`,
      revisionAttr: root?.getAttribute("data-board-revision") ?? "",
    };
  }, boardId);
}

test("measures visible and hidden-then-reopened whiteboard live canvas repaint timing (#338)", async ({ page }, info) => {
  const f = await startFixture(page);
  const captureDir = process.env.REPAINT_SHOTS_DIR;
  if (captureDir) await mkdir(captureDir, { recursive: true });
  const shot = async (name: string) => {
    await page.screenshot({ path: info.outputPath(name), animations: "disabled" });
    if (captureDir) await page.screenshot({ path: path.join(captureDir, name), animations: "disabled" });
  };
  try {
    const created = await f.command({ requestId: "r-create-1", operation: "whiteboard.create", payload: { title: "主白板" } });
    expect(created).toMatchObject({ status: "applied", saved: true });
    const board1 = (created.result as { tabId: string }).tabId;
    const target1 = { ...created.target, tabId: board1 };
    await expect(panel(page).locator(`.workbench-canvas[data-board-id="${board1}"][data-board-saved="true"]`)).toBeVisible();

    const r0 = await f.command({ requestId: "r-read-0", operation: "whiteboard.read", target: target1 });
    // Place a large, prominent label well inside the visible viewport; A and B have identical box width/height.
    const seed = await f.command({
      requestId: "r-seed-a",
      operation: "whiteboard.patch",
      target: target1,
      expectedRevision: r0.revision,
      payload: {
        ops: [
          { op: "add", id: "box", type: "rectangle", x: 60, y: 80, width: 300, height: 140, backgroundColor: "#ffffff", strokeColor: "#111111" },
          { op: "add", id: "label", type: "text", x: 90, y: 120, width: 220, height: 60, text: "AAAA", fontSize: 48, fontFamily: 2, strokeColor: "#111111" },
        ],
      },
    });
    expect(seed).toMatchObject({ status: "applied", saved: true });

    // Wait for first painted frame containing AAAA.
    await expect.poll(async () => (await snapshotStaticCanvas(page, board1)).nonWhite).toBeGreaterThan(200);
    const snapA = await snapshotStaticCanvas(page, board1);
    await shot("01-visible-A.png");

    // === Case 1: Visible throughout, patch AAAA -> BBBB (same dimensions) without any user interaction ===
    const tSubmit1 = Date.now();
    const patchB = await f.command({
      requestId: "r-patch-b",
      operation: "whiteboard.patch",
      target: target1,
      expectedRevision: seed.revision,
      payload: { ops: [{ op: "update", id: "label", changes: { text: "BBBB" } }] },
    });
    const tSaved1 = Date.now();
    expect(patchB).toMatchObject({ status: "applied", saved: true });

    // Poll live static canvas bitmap WITHOUT interacting with the editor.
    let snapB = await snapshotStaticCanvas(page, board1);
    const tPollStart1 = Date.now();
    while (snapB.hash === snapA.hash && Date.now() - tPollStart1 < 5000) {
      await page.waitForTimeout(20);
      snapB = await snapshotStaticCanvas(page, board1);
    }
    const tFirstFrameB = Date.now();
    await shot("02-visible-B.png");
    console.log("CASE1_VISIBLE", JSON.stringify({
      submitToSaveMs: tSaved1 - tSubmit1,
      saveToFirstFrameMs: tFirstFrameB - tSaved1,
      submitToFirstFrameMs: tFirstFrameB - tSubmit1,
      snapA,
      snapB,
    }));
    expect(snapB.hash).not.toBe(snapA.hash);

    // Duplicate retry of the same requestId returns saved duplicate receipt without reverting or corrupting live pixels.
    const dupB = await f.command({
      requestId: "r-patch-b",
      operation: "whiteboard.patch",
      target: target1,
      expectedRevision: seed.revision,
      payload: { ops: [{ op: "update", id: "label", changes: { text: "BBBB" } }] },
    });
    expect(dupB).toMatchObject({ status: "applied", saved: true, revision: patchB.revision });
    expect((await snapshotStaticCanvas(page, board1)).hash).toBe(snapB.hash);

    // === Case 2: Hidden by switching to a second whiteboard tab, patch BBBB -> CCCC while hidden, switch back without panning/clicking canvas ===
    const created2 = await f.command({ requestId: "r-create-2", operation: "whiteboard.create", payload: { title: "第二白板" } });
    expect(created2).toMatchObject({ status: "applied", saved: true });
    const board2 = (created2.result as { tabId: string }).tabId;
    await expect(panel(page).locator(`.workbench-canvas[data-board-id="${board2}"]`)).toBeVisible();
    await expect(panel(page).locator(`.workbench-canvas[data-board-id="${board1}"]`)).toBeHidden();

    const tSubmit2 = Date.now();
    const patchC = await f.command({
      requestId: "r-patch-c",
      operation: "whiteboard.patch",
      target: target1,
      expectedRevision: patchB.revision,
      payload: { ops: [{ op: "update", id: "label", changes: { text: "CCCC" } }] },
    });
    const tSaved2 = Date.now();
    expect(patchC).toMatchObject({ status: "applied", saved: true });

    // Switch back to board1 tab (no pan/click on canvas).
    await panel(page).getByRole("tab", { name: /主白板/ }).click();
    await expect(panel(page).locator(`.workbench-canvas[data-board-id="${board1}"]`)).toBeVisible();
    const tShown2 = Date.now();
    let snapC = await snapshotStaticCanvas(page, board1);
    const tPollStart2 = Date.now();
    while ((snapC.hash === snapB.hash || snapC.nonWhite < 200) && Date.now() - tPollStart2 < 5000) {
      await page.waitForTimeout(20);
      snapC = await snapshotStaticCanvas(page, board1);
    }
    const tFirstFrameC = Date.now();
    await shot("03-tab-switch-C.png");
    console.log("CASE2_HIDDEN_TAB", JSON.stringify({
      submitToSaveMs: tSaved2 - tSubmit2,
      shownToFirstFrameMs: tFirstFrameC - tShown2,
      snapBHash: snapB.hash,
      snapC,
    }));
    expect(snapC.nonWhite).toBeGreaterThan(200);
    expect(snapC.hash).not.toBe(snapB.hash);

    // === Case 2b: Hidden behind second tab WHILE Workbench expands to main area (layout width changes), Bot patches CCCC -> EEEE, then switch back without touching canvas ===
    await panel(page).getByRole("tab", { name: /第二白板/ }).click();
    await expect(panel(page).locator(`.workbench-canvas[data-board-id="${board1}"]`)).toBeHidden();
    await panel(page).getByRole("button", { name: "展开到主区", exact: true }).click();
    const tSubmit2b = Date.now();
    const patchE = await f.command({
      requestId: "r-patch-e",
      operation: "whiteboard.patch",
      target: target1,
      expectedRevision: patchC.revision,
      payload: { ops: [{ op: "update", id: "label", changes: { text: "EEEE" } }] },
    });
    const tSaved2b = Date.now();
    expect(patchE).toMatchObject({ status: "applied", saved: true });
    await panel(page).getByRole("tab", { name: /主白板/ }).click();
    await expect(panel(page).locator(`.workbench-canvas[data-board-id="${board1}"]`)).toBeVisible();
    const tShown2b = Date.now();
    let snapE = await snapshotStaticCanvas(page, board1);
    const tPollStart2b = Date.now();
    while ((snapE.hash === snapC.hash || snapE.nonWhite < 200 || snapE.rectW <= snapC.rectW) && Date.now() - tPollStart2b < 5000) {
      await page.waitForTimeout(20);
      snapE = await snapshotStaticCanvas(page, board1);
    }
    const tFirstFrameE = Date.now();
    await shot("03b-hidden-expanded-E.png");
    console.log("CASE2B_HIDDEN_EXPANDED", JSON.stringify({
      submitToSaveMs: tSaved2b - tSubmit2b,
      shownToFirstFrameMs: tFirstFrameE - tShown2b,
      snapCHash: snapC.hash,
      snapE,
    }));
    expect(snapE.nonWhite).toBeGreaterThan(200);
    expect(snapE.rectW).toBeGreaterThan(snapC.rectW);
    expect(snapE.hash).not.toBe(snapC.hash);

    // === Case 3: Workbench panel closed ("返回聊天") rejects patch cleanly with workbench_hidden; reopening shows latest saved EEEE ===
    await panel(page).getByRole("button", { name: "返回聊天", exact: true }).click();
    await expect(panel(page)).toBeHidden();

    const patchHidden = await f.command({
      requestId: "r-patch-hidden",
      operation: "whiteboard.patch",
      target: target1,
      expectedRevision: patchE.revision,
      payload: { ops: [{ op: "update", id: "label", changes: { text: "DDDD" } }] },
    });
    expect(patchHidden).toMatchObject({ status: "not_executed", error: "workbench_hidden" });

    await page.getByRole("button", { name: "工作台", exact: true }).click();
    await expect(panel(page)).toBeVisible();
    await expect(panel(page).locator(`.workbench-canvas[data-board-id="${board1}"]`)).toBeVisible();
    await expect.poll(async () => (await snapshotStaticCanvas(page, board1)).hash).toBe(snapE.hash);

    // === Case 4: Reload app and reopen board1 — latest saved EEEE renders cleanly without extra interaction ===
    await page.reload();
    await waitForClientOnline(page);
    await selectConversation(page, f.conversation.title);
    await page.getByRole("button", { name: "工作台", exact: true }).click();
    await expect(panel(page).locator(`.workbench-canvas[data-board-id="${board1}"][data-board-saved="true"]`)).toBeVisible();
    await expect.poll(async () => (await snapshotStaticCanvas(page, board1)).nonWhite).toBeGreaterThan(200);
    const snapReload = await snapshotStaticCanvas(page, board1);
    await shot("04-reopen-E.png");
    expect(snapReload.revisionAttr).toBe(String(patchE.revision));
    const readAfterReload = await f.command({ requestId: "r-read-reload", operation: "whiteboard.read", target: { ...(await f.command({ requestId: "r-list-reload", operation: "tabs.list" })).target, tabId: board1 } });
    const reloadedLabel = (readAfterReload.result as { scene: { elements: Record<string, unknown>[] } }).scene.elements.find(el => el.id === "label")!;
    expect(reloadedLabel.text).toBe("EEEE");
  } finally {
    await f.close();
  }
});
