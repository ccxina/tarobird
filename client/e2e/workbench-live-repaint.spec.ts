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
  await hub.profile.update({ name: "示例主机", revision: (await hub.profile.read()).revision });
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

type CanvasSnap = {
  found: true;
  width: number;
  height: number;
  rectW: number;
  rectH: number;
  nonWhite: number;
  /** Full-canvas non-white pixel hash (sensitive to canvas size/scroll). */
  hash: string;
  /** Tight ink-bbox normalized hash (invariant to canvas size/translation; changes ONLY when drawn strokes/glyphs change). */
  inkHash: string;
  inkW: number;
  inkH: number;
  revisionAttr: string;
  savedAttr: string;
};

/** Capture pixel summary, full-canvas hash, AND size-invariant tight-ink crop hash of the live Excalidraw static canvas (NO user interaction). */
async function snapshotStaticCanvas(page: Page, boardId: string): Promise<CanvasSnap | { found: false }> {
  return page.evaluate(id => {
    const root = document.querySelector(`.workbench-canvas[data-board-id="${id}"]`);
    const canvas = root?.querySelector<HTMLCanvasElement>("canvas.excalidraw__canvas.static")
      ?? root?.querySelector<HTMLCanvasElement>("canvas");
    if (!canvas) return { found: false as const };
    const w = canvas.width, h = canvas.height;
    const rect = canvas.getBoundingClientRect();
    const revisionAttr = root?.getAttribute("data-board-revision") ?? "";
    const savedAttr = root?.getAttribute("data-board-saved") ?? "";
    if (w === 0 || h === 0) {
      return { found: true as const, width: w, height: h, rectW: Math.round(rect.width), rectH: Math.round(rect.height), nonWhite: 0, hash: "0x0", inkHash: "0x0", inkW: 0, inkH: 0, revisionAttr, savedAttr };
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return { found: false as const };
    const data = ctx.getImageData(0, 0, w, h).data;
    let nonWhite = 0;
    let h1 = 2166136261 >>> 0;
    let minX = w, minY = h, maxX = -1, maxY = -1;
    for (let y = 0; y < h; y++) {
      const rowOff = y * w * 4;
      for (let x = 0; x < w; x++) {
        const i = rowOff + x * 4;
        const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!, a = data[i + 3]!;
        if (a > 0 && (r < 245 || g < 245 || b < 245)) {
          nonWhite++;
          h1 = Math.imul(h1 ^ ((y * w + x) & 0xffff) ^ (r << 16) ^ (g << 8) ^ b, 16777619) >>> 0;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    let inkHash = 2166136261 >>> 0;
    const inkW = maxX >= minX ? maxX - minX + 1 : 0;
    const inkH = maxY >= minY ? maxY - minY + 1 : 0;
    if (inkW > 0 && inkH > 0) {
      for (let y = minY; y <= maxY; y++) {
        const dy = y - minY;
        const rowOff = y * w * 4;
        for (let x = minX; x <= maxX; x++) {
          const i = rowOff + x * 4;
          const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!, a = data[i + 3]!;
          if (a > 0 && (r < 245 || g < 245 || b < 245)) {
            const dx = x - minX;
            inkHash = Math.imul(inkHash ^ ((dy * inkW + dx) & 0xffff) ^ (r << 16) ^ (g << 8) ^ b, 16777619) >>> 0;
          }
        }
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
      inkHash: `0x${inkHash.toString(16)}`,
      inkW,
      inkH,
      revisionAttr,
      savedAttr,
    };
  }, boardId);
}

/**
 * Install a pre-submit MutationObserver + continuous requestAnimationFrame watcher
 * BEFORE submitting a patch so we capture exact wall-clock timings for:
 *  - `sceneApplyAt`: when `data-board-revision` flips to `targetRevision`
 *  - `savedAttrAt`: when `data-board-saved="true"` is observed on `targetRevision`
 *  - `firstVisibleAt`: when the board canvas first becomes visible (rectW > 0)
 *  - `firstNewFrameAt`: first animation frame whose size-invariant `inkHash` differs from `baselineInkHash` (with nonWhite > 200)
 */
async function installPreSubmitWatcher(page: Page, boardId: string, targetRevision: number, baselineInkHash: string) {
  await page.evaluate(({ id, rev, baseInk }) => {
    const prev = (window as unknown as { __tbRepaintStop?: () => void }).__tbRepaintStop;
    prev?.();
    const state = {
      startedAt: Date.now(),
      sceneApplyAt: null as number | null,
      savedAttrAt: null as number | null,
      firstVisibleAt: null as number | null,
      firstNewFrameAt: null as number | null,
      firstNewSnap: null as Record<string, unknown> | null,
      rafCount: 0,
      stopped: false,
    };
    const findRoot = () => document.querySelector(`.workbench-canvas[data-board-id="${id}"]`);
    const checkAttrs = () => {
      const root = findRoot();
      if (!root) return;
      const now = Date.now();
      const r = root.getAttribute("data-board-revision") ?? "";
      const s = root.getAttribute("data-board-saved") ?? "";
      if (r === String(rev)) {
        if (state.sceneApplyAt === null) state.sceneApplyAt = now;
        if (s === "true" && state.savedAttrAt === null) state.savedAttrAt = now;
      }
    };
    const panelEl = document.querySelector('[aria-label="工作台"]') ?? document.body;
    const observer = new MutationObserver(checkAttrs);
    observer.observe(panelEl, { attributes: true, childList: true, subtree: true, attributeFilter: ["data-board-revision", "data-board-saved", "data-board-id"] });
    checkAttrs();

    const sampleInk = () => {
      const root = findRoot();
      const canvas = root?.querySelector<HTMLCanvasElement>("canvas.excalidraw__canvas.static")
        ?? root?.querySelector<HTMLCanvasElement>("canvas");
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || canvas.width <= 0 || canvas.height <= 0) return null;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      const w = canvas.width, h = canvas.height;
      const data = ctx.getImageData(0, 0, w, h).data;
      let nonWhite = 0, h1 = 2166136261 >>> 0;
      let minX = w, minY = h, maxX = -1, maxY = -1;
      for (let y = 0; y < h; y++) {
        const rowOff = y * w * 4;
        for (let x = 0; x < w; x++) {
          const i = rowOff + x * 4;
          const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!, a = data[i + 3]!;
          if (a > 0 && (r < 245 || g < 245 || b < 245)) {
            nonWhite++;
            h1 = Math.imul(h1 ^ ((y * w + x) & 0xffff) ^ (r << 16) ^ (g << 8) ^ b, 16777619) >>> 0;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      let inkHash = 2166136261 >>> 0;
      const inkW = maxX >= minX ? maxX - minX + 1 : 0;
      const inkH = maxY >= minY ? maxY - minY + 1 : 0;
      if (inkW > 0 && inkH > 0) {
        for (let y = minY; y <= maxY; y++) {
          const dy = y - minY;
          const rowOff = y * w * 4;
          for (let x = minX; x <= maxX; x++) {
            const i = rowOff + x * 4;
            const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!, a = data[i + 3]!;
            if (a > 0 && (r < 245 || g < 245 || b < 245)) {
              const dx = x - minX;
              inkHash = Math.imul(inkHash ^ ((dy * inkW + dx) & 0xffff) ^ (r << 16) ^ (g << 8) ^ b, 16777619) >>> 0;
            }
          }
        }
      }
      return {
        width: w, height: h, rectW: Math.round(rect.width), rectH: Math.round(rect.height),
        nonWhite, hash: `0x${h1.toString(16)}`, inkHash: `0x${inkHash.toString(16)}`, inkW, inkH,
        revisionAttr: root?.getAttribute("data-board-revision") ?? "",
        savedAttr: root?.getAttribute("data-board-saved") ?? "",
      };
    };

    let rafId = 0;
    const tick = () => {
      if (state.stopped) return;
      state.rafCount++;
      checkAttrs();
      const now = Date.now();
      const snap = sampleInk();
      if (snap) {
        if (state.firstVisibleAt === null) state.firstVisibleAt = now;
        if (state.firstNewFrameAt === null && snap.nonWhite > 200 && snap.inkHash !== baseInk) {
          state.firstNewFrameAt = now;
          state.firstNewSnap = snap;
        }
      }
      if (state.firstNewFrameAt === null || state.sceneApplyAt === null || state.savedAttrAt === null) {
        rafId = requestAnimationFrame(tick);
      }
    };
    rafId = requestAnimationFrame(tick);
    (window as unknown as { __tbRepaintState?: typeof state; __tbRepaintStop?: () => void }).__tbRepaintState = state;
    (window as unknown as { __tbRepaintStop?: () => void }).__tbRepaintStop = () => {
      state.stopped = true;
      cancelAnimationFrame(rafId);
      observer?.disconnect();
    };
  }, { id: boardId, rev: targetRevision, baseInk: baselineInkHash });
}

async function waitForWatchedNewFrame(page: Page) {
  await expect.poll(async () => page.evaluate(() => {
    const s = (window as unknown as { __tbRepaintState?: { firstNewFrameAt: number | null; sceneApplyAt: number | null } }).__tbRepaintState;
    return Boolean(s && s.firstNewFrameAt !== null && s.sceneApplyAt !== null);
  }), { timeout: 5000 }).toBe(true);
  return page.evaluate(() => {
    const w = window as unknown as { __tbRepaintState?: Record<string, unknown>; __tbRepaintStop?: () => void };
    w.__tbRepaintStop?.();
    return w.__tbRepaintState!;
  }) as Promise<{
    startedAt: number;
    sceneApplyAt: number;
    savedAttrAt: number | null;
    firstVisibleAt: number | null;
    firstNewFrameAt: number;
    firstNewSnap: CanvasSnap;
    rafCount: number;
  }>;
}

test("measures visible and hidden-then-reopened whiteboard live canvas repaint timing with same-size references (#338)", async ({ page }, info) => {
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
    // Place a large, prominent label inside a crisp rectangle; AAAA/BBBB/CCCC/EEEE share identical box bounds.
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

    await expect.poll(async () => {
      const s = await snapshotStaticCanvas(page, board1);
      return s.found ? s.nonWhite : 0;
    }).toBeGreaterThan(200);
    const snapA = (await snapshotStaticCanvas(page, board1)) as CanvasSnap;
    await shot("01-visible-A.png");

    // === Case 1: Visible throughout, patch AAAA -> BBBB (same canvas dimensions, pre-submit rAF/MutationObserver) ===
    await installPreSubmitWatcher(page, board1, seed.revision! + 1, snapA.inkHash);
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
    const w1 = await waitForWatchedNewFrame(page);
    const snapB = w1.firstNewSnap;
    await shot("02-visible-B.png");
    console.log("CASE1_VISIBLE", JSON.stringify({
      submitToSceneApplyMs: w1.sceneApplyAt - tSubmit1,
      submitToSaveMs: tSaved1 - tSubmit1,
      submitToFirstFrameMs: w1.firstNewFrameAt - tSubmit1,
      sceneApplyToFirstFrameMs: w1.firstNewFrameAt - w1.sceneApplyAt,
      saveToFirstFrameMs: w1.firstNewFrameAt - tSaved1,
      sameCanvasDims: snapB.width === snapA.width && snapB.height === snapA.height,
      snapA: { width: snapA.width, height: snapA.height, nonWhite: snapA.nonWhite, hash: snapA.hash, inkHash: snapA.inkHash },
      snapB: { width: snapB.width, height: snapB.height, nonWhite: snapB.nonWhite, hash: snapB.hash, inkHash: snapB.inkHash },
    }));
    expect(snapB.width).toBe(snapA.width);
    expect(snapB.height).toBe(snapA.height);
    expect(snapB.hash).not.toBe(snapA.hash);
    expect(snapB.inkHash).not.toBe(snapA.inkHash);

    // Duplicate retry of the same requestId returns saved receipt without reverting or altering live pixels.
    const dupB = await f.command({
      requestId: "r-patch-b",
      operation: "whiteboard.patch",
      target: target1,
      expectedRevision: seed.revision,
      payload: { ops: [{ op: "update", id: "label", changes: { text: "BBBB" } }] },
    });
    expect(dupB).toMatchObject({ status: "applied", saved: true, revision: patchB.revision });
    expect(((await snapshotStaticCanvas(page, board1)) as CanvasSnap).inkHash).toBe(snapB.inkHash);

    // === Case 2: Hidden behind second tab, patch BBBB -> CCCC while hidden, switch back without panning/clicking canvas ===
    const created2 = await f.command({ requestId: "r-create-2", operation: "whiteboard.create", payload: { title: "第二白板" } });
    expect(created2).toMatchObject({ status: "applied", saved: true });
    const board2 = (created2.result as { tabId: string }).tabId;
    await expect(panel(page).locator(`.workbench-canvas[data-board-id="${board2}"]`)).toBeVisible();
    await expect(panel(page).locator(`.workbench-canvas[data-board-id="${board1}"]`)).toBeHidden();

    await installPreSubmitWatcher(page, board1, patchB.revision! + 1, snapB.inkHash);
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

    const tClickTab1 = Date.now();
    await panel(page).getByRole("tab", { name: /主白板/ }).click();
    const w2 = await waitForWatchedNewFrame(page);
    const snapC = w2.firstNewSnap;
    await shot("03-tab-switch-C.png");
    console.log("CASE2_HIDDEN_TAB", JSON.stringify({
      submitToSceneApplyMs: w2.sceneApplyAt - tSubmit2,
      submitToSaveMs: tSaved2 - tSubmit2,
      tabClickToFirstFrameMs: w2.firstNewFrameAt - tClickTab1,
      visibleToFirstFrameMs: w2.firstVisibleAt !== null ? w2.firstNewFrameAt - w2.firstVisibleAt : null,
      sameCanvasDims: snapC.width === snapB.width && snapC.height === snapB.height,
      snapBInk: snapB.inkHash,
      snapC: { width: snapC.width, height: snapC.height, nonWhite: snapC.nonWhite, hash: snapC.hash, inkHash: snapC.inkHash },
    }));
    expect(snapC.width).toBe(snapB.width);
    expect(snapC.height).toBe(snapB.height);
    expect(snapC.nonWhite).toBeGreaterThan(200);
    expect(snapC.hash).not.toBe(snapB.hash);
    expect(snapC.inkHash).not.toBe(snapB.inkHash);

    // === Case 2b: Hidden behind second tab WHILE Workbench expands to main area, patch CCCC -> EEEE, switch back without touching canvas ===
    // Verify BOTH size-invariant inkHash AND exact same-size expanded ground-truth references (CCCC vs EEEE at expanded dimensions)
    // so a stale-CCCC canvas rendered at the expanded size CANNOT falsely pass.
    await panel(page).getByRole("tab", { name: /第二白板/ }).click();
    await expect(panel(page).locator(`.workbench-canvas[data-board-id="${board1}"]`)).toBeHidden();
    await panel(page).getByRole("button", { name: "展开到主区", exact: true }).click();

    await installPreSubmitWatcher(page, board1, patchC.revision! + 1, snapC.inkHash);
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

    const tClickTab1b = Date.now();
    await panel(page).getByRole("tab", { name: /主白板/ }).click();
    const w2b = await waitForWatchedNewFrame(page);
    // Wait until the canvas has also settled at the expanded width (rectW > snapC.rectW).
    await expect.poll(async () => {
      const s = await snapshotStaticCanvas(page, board1);
      return s.found ? s.rectW : 0;
    }).toBeGreaterThan(snapC.rectW);
    const snapE = (await snapshotStaticCanvas(page, board1)) as CanvasSnap;
    await shot("03b-hidden-expanded-E.png");

    // Capture exact same-size expanded ground-truth references (CCCC and EEEE at the IDENTICAL expanded canvas dimensions)
    // so we prove snapE matches expanded EEEE and differs from expanded CCCC (not merely from a canvas resize).
    const refPatchC = await f.command({
      requestId: "r-ref-expanded-c",
      operation: "whiteboard.patch",
      target: target1,
      expectedRevision: patchE.revision,
      payload: { ops: [{ op: "update", id: "label", changes: { text: "CCCC" } }] },
    });
    expect(refPatchC).toMatchObject({ status: "applied", saved: true });
    await expect.poll(async () => ((await snapshotStaticCanvas(page, board1)) as CanvasSnap).inkHash).not.toBe(snapE.inkHash);
    const refCExpanded = (await snapshotStaticCanvas(page, board1)) as CanvasSnap;

    const refPatchE = await f.command({
      requestId: "r-ref-expanded-e",
      operation: "whiteboard.patch",
      target: target1,
      expectedRevision: refPatchC.revision,
      payload: { ops: [{ op: "update", id: "label", changes: { text: "EEEE" } }] },
    });
    expect(refPatchE).toMatchObject({ status: "applied", saved: true });
    await expect.poll(async () => ((await snapshotStaticCanvas(page, board1)) as CanvasSnap).inkHash).toBe(snapE.inkHash);
    const refEExpanded = (await snapshotStaticCanvas(page, board1)) as CanvasSnap;

    console.log("CASE2B_HIDDEN_EXPANDED", JSON.stringify({
      submitToSceneApplyMs: w2b.sceneApplyAt - tSubmit2b,
      submitToSaveMs: tSaved2b - tSubmit2b,
      tabClickToFirstFrameMs: w2b.firstNewFrameAt - tClickTab1b,
      visibleToFirstFrameMs: w2b.firstVisibleAt !== null ? w2b.firstNewFrameAt - w2b.firstVisibleAt : null,
      snapCCompactInk: snapC.inkHash,
      refCExpanded: { width: refCExpanded.width, height: refCExpanded.height, nonWhite: refCExpanded.nonWhite, hash: refCExpanded.hash, inkHash: refCExpanded.inkHash },
      snapE: { width: snapE.width, height: snapE.height, nonWhite: snapE.nonWhite, hash: snapE.hash, inkHash: snapE.inkHash },
      refEExpanded: { width: refEExpanded.width, height: refEExpanded.height, nonWhite: refEExpanded.nonWhite, hash: refEExpanded.hash, inkHash: refEExpanded.inkHash },
    }));
    // Tight-ink signature of CCCC is invariant across compact (399px) vs expanded (1167px) canvas sizes!
    expect(refCExpanded.inkHash).toBe(snapC.inkHash);
    // Exact same-size expanded comparison proves snapE rendered EEEE and NOT stale CCCC.
    expect(snapE.width).toBe(refCExpanded.width);
    expect(snapE.height).toBe(refCExpanded.height);
    expect(snapE.hash).not.toBe(refCExpanded.hash);
    expect(snapE.inkHash).not.toBe(refCExpanded.inkHash);
    expect(snapE.width).toBe(refEExpanded.width);
    expect(snapE.height).toBe(refEExpanded.height);
    expect(snapE.hash).toBe(refEExpanded.hash);
    expect(snapE.inkHash).toBe(refEExpanded.inkHash);

    // === Case 3: Workbench panel closed ("返回聊天") rejects patch cleanly with workbench_hidden; reopening shows latest saved EEEE ===
    await panel(page).getByRole("button", { name: "返回聊天", exact: true }).click();
    await expect(panel(page)).toBeHidden();

    const patchHidden = await f.command({
      requestId: "r-patch-hidden",
      operation: "whiteboard.patch",
      target: target1,
      expectedRevision: refPatchE.revision,
      payload: { ops: [{ op: "update", id: "label", changes: { text: "DDDD" } }] },
    });
    expect(patchHidden).toMatchObject({ status: "not_executed", error: "workbench_hidden" });

    await page.getByRole("button", { name: "工作台", exact: true }).click();
    await expect(panel(page)).toBeVisible();
    await expect(panel(page).locator(`.workbench-canvas[data-board-id="${board1}"]`)).toBeVisible();
    await expect.poll(async () => ((await snapshotStaticCanvas(page, board1)) as CanvasSnap).inkHash).toBe(snapE.inkHash);

    // === Case 4: Reload app and reopen board1 — latest saved EEEE renders cleanly without extra interaction ===
    await page.reload();
    await waitForClientOnline(page);
    await selectConversation(page, f.conversation.title);
    await page.getByRole("button", { name: "工作台", exact: true }).click();
    await expect(panel(page).locator(`.workbench-canvas[data-board-id="${board1}"][data-board-saved="true"]`)).toBeVisible();
    await expect.poll(async () => {
      const s = await snapshotStaticCanvas(page, board1);
      return s.found ? s.inkHash : "";
    }).toBe(snapE.inkHash);
    const snapReload = (await snapshotStaticCanvas(page, board1)) as CanvasSnap;
    await shot("04-reopen-E.png");
    expect(snapReload.revisionAttr).toBe(String(refPatchE.revision));
    const readAfterReload = await f.command({ requestId: "r-read-reload", operation: "whiteboard.read", target: { ...(await f.command({ requestId: "r-list-reload", operation: "tabs.list" })).target, tabId: board1 } });
    const reloadedLabel = (readAfterReload.result as { scene: { elements: Record<string, unknown>[] } }).scene.elements.find(el => el.id === "label")!;
    expect(reloadedLabel.text).toBe("EEEE");
  } finally {
    await f.close();
  }
});
