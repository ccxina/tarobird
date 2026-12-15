import { test, expect } from "@playwright/test";
import type { ViteDevServer } from "vite";
import { createServer } from "./fixtures/vite.js";

let server: ViteDevServer;

test.beforeAll(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
});

test.afterAll(async () => {
  await server?.close();
});

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/remote-screen.html");
  await page.getByRole("button", { name: "连接屏幕", exact: true }).click();
  await expect(page.getByRole("button", { name: "开始控制", exact: true })).toBeEnabled();
});

test("desktop fullscreen uses a narrow top-center trigger and compact centered floating island leaving top corners uncovered and clickable", async ({ page }, info) => {
  await page.getByRole("button", { name: "全屏", exact: true }).click();
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-fullscreen-island/);

  // 1. Expanded island bounding box: compact, centered horizontally, never covers top-left or top-right corners.
  const island = await page.evaluate(() => {
    const chrome = document.querySelector(".screen-chrome")!.getBoundingClientRect();
    const topLeftHit = document.elementFromPoint(20, 12);
    const appMenuHit = document.elementFromPoint(180, 12);
    const topRightHit = document.elementFromPoint(1260, 12);
    const winButtonsHit = document.elementFromPoint(1160, 12);
    const inChrome = (el: Element | null) => !!el?.closest(".screen-chrome");
    return {
      left: chrome.left,
      right: chrome.right,
      top: chrome.top,
      width: chrome.width,
      center: (chrome.left + chrome.right) / 2,
      viewportWidth: innerWidth,
      topLeftUncovered: !inChrome(topLeftHit),
      appMenuUncovered: !inChrome(appMenuHit),
      topRightUncovered: !inChrome(topRightHit),
      winButtonsUncovered: !inChrome(winButtonsHit),
    };
  });
  expect(island.center).toBeCloseTo(island.viewportWidth / 2, 0);
  expect(island.width).toBeLessThanOrEqual(680);
  expect(island.left).toBeGreaterThanOrEqual(300);
  expect(island.right).toBeLessThanOrEqual(980);
  expect(island.topLeftUncovered).toBe(true);
  expect(island.appMenuUncovered).toBe(true);
  expect(island.topRightUncovered).toBe(true);
  expect(island.winButtonsUncovered).toBe(true);

  await page.screenshot({ path: info.outputPath("fullscreen-island-light.png") });

  // 2. While expanded and controlling, clicking the top-left corner (macOS Apple menu area)
  //    delivers the remote click directly to the canvas AND collapses the island immediately.
  await page.getByRole("button", { name: "开始控制", exact: true }).click();
  await expect(page.getByRole("button", { name: "停止控制", exact: true })).toBeVisible();
  const canvasBox = await page.locator("canvas").boundingBox();
  const targetX = canvasBox!.x + 20;
  const targetY = canvasBox!.y + 12;
  await page.evaluate(() => { (window as any).screenFixture.commands.length = 0; });
  await page.mouse.click(targetX, targetY);
  await expect.poll(() =>
    page.evaluate(() =>
      (window as any).screenFixture.commands.some((c: any) => c.type === "input" && c.event.kind === "button" && c.event.down),
    ),
  ).toBe(true);
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/);
  await expect(page.getByRole("button", { name: "显示屏幕工具栏", exact: true })).toBeVisible();

  // 3. Collapsed trigger bounding box: ~120 px wide, at most 2 px tall, centered (does not cover x < 350 or x > 930).
  const trigger = await page.evaluate(() => {
    const zone = document.querySelector(".screen-fullscreen-hover-zone")!.getBoundingClientRect();
    const handle = document.querySelector(".screen-reveal")!.getBoundingClientRect();
    const leftEdgeHit = document.elementFromPoint(16, 4);
    const rightEdgeHit = document.elementFromPoint(1264, 4);
    const inTrigger = (el: Element | null) => !!el?.closest(".screen-fullscreen-hover-zone");
    return {
      zone: { left: zone.left, right: zone.right, top: zone.top, width: zone.width, height: zone.height, center: (zone.left + zone.right) / 2 },
      handle: { left: handle.left, right: handle.right, top: handle.top, width: handle.width, height: handle.height, center: (handle.left + handle.right) / 2 },
      viewportWidth: innerWidth,
      leftEdgeClear: !inTrigger(leftEdgeHit),
      rightEdgeClear: !inTrigger(rightEdgeHit),
    };
  });
  expect(trigger.zone.center).toBeCloseTo(trigger.viewportWidth / 2, 0);
  expect(trigger.zone.width).toBeGreaterThanOrEqual(110);
  expect(trigger.zone.width).toBeLessThanOrEqual(130);
  expect(trigger.zone.top).toBe(0);
  expect(trigger.zone.height).toBeLessThanOrEqual(2);
  expect(trigger.zone.left).toBeGreaterThanOrEqual(350);
  expect(trigger.zone.right).toBeLessThanOrEqual(930);
  expect(trigger.handle.left).toBeGreaterThanOrEqual(350);
  expect(trigger.handle.right).toBeLessThanOrEqual(930);
  expect(trigger.leftEdgeClear).toBe(true);
  expect(trigger.rightEdgeClear).toBe(true);

  // 3b. Pressing the edge zone beside the handle keeps canvas focus and control (no blur release).
  const releasesBefore = await page.evaluate(() => (window as any).screenFixture.commands.filter((c: any) => c.type === "release").length);
  await page.mouse.click(trigger.zone.left + 8, trigger.zone.top + 1);
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("CANVAS");
  expect(await page.evaluate(() => (window as any).screenFixture.commands.filter((c: any) => c.type === "release").length)).toBe(releasesBefore);
  await page.mouse.move(200, 400);

  // 4. Resting pointer at top-left (Apple menu) and top-right (Windows titlebar buttons) NEVER reveals toolbar.
  await page.mouse.move(16, 4);
  await page.waitForTimeout(550);
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/);
  await page.mouse.move(1264, 4);
  await page.waitForTimeout(550);
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/);

  // 5. Resting on the handle below the 2 px edge, or passing quickly along the edge (< 400ms), does NOT open the toolbar.
  await page.mouse.move(640, 10);
  await page.waitForTimeout(550);
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/);
  await page.mouse.move(640, 1);
  await page.waitForTimeout(180);
  await page.mouse.move(640, 260);
  await page.waitForTimeout(450);
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/);

  // 6. Dwelling at the top edge of the narrow top-center trigger for >= 400ms opens the compact island toolbar.
  await page.mouse.move(640, 1);
  await page.waitForTimeout(200);
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/);
  await expect(page.locator(".screen-chrome")).not.toHaveClass(/screen-chrome-hidden/, { timeout: 1000 });
});

test("desktop fullscreen toolbar toggles immediately via pull-tab handle and Ctrl+Alt+Shift+T without dropping control, and pauses auto-hide for popovers", async ({ page }, info) => {
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await page.getByRole("button", { name: "全屏", exact: true }).click();
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);
  await page.screenshot({ path: info.outputPath("fullscreen-island-dark.png") });

  // Collapse immediately via the collapse pull-tab handle.
  await page.getByRole("button", { name: "隐藏屏幕工具栏", exact: true }).click();
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/);

  // Re-open immediately via the centered pull-tab handle (no dwell).
  await page.getByRole("button", { name: "显示屏幕工具栏", exact: true }).click();
  await expect(page.locator(".screen-chrome")).not.toHaveClass(/screen-chrome-hidden/);

  // Start controlling, verify Ctrl+Alt+Shift+T toggles cleanly without leaking KeyT or dropping control.
  await page.getByRole("button", { name: "开始控制", exact: true }).click();
  await expect(page.getByRole("button", { name: "停止控制", exact: true })).toBeVisible();
  await page.evaluate(() => { (window as any).screenFixture.commands.length = 0; });

  await page.keyboard.press("Control+Alt+Shift+KeyT");
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/);
  await page.keyboard.press("Control+Alt+Shift+KeyT");
  await expect(page.locator(".screen-chrome")).not.toHaveClass(/screen-chrome-hidden/);
  await expect(page.getByRole("button", { name: "停止控制", exact: true })).toBeVisible();
  const leakedKeys = await page.evaluate(() =>
    (window as any).screenFixture.commands.filter((c: any) => c.type === "input" && c.event.kind === "key" && c.event.code === "KeyT"),
  );
  expect(leakedKeys).toEqual([]);

  // Open More actions popover -> auto-hide pauses even when pointer moves away.
  await page.getByRole("button", { name: "屏幕更多操作", exact: true }).click();
  await expect(page.getByRole("region", { name: "屏幕更多操作", exact: true })).toBeVisible();
  await page.mouse.move(200, 400);
  await page.waitForTimeout(2700);
  await expect(page.locator(".screen-chrome")).not.toHaveClass(/screen-chrome-hidden/);
  await expect(page.getByRole("region", { name: "屏幕更多操作", exact: true })).toBeVisible();

  // Close More actions popover -> auto-hides cleanly after leaving.
  await page.getByRole("button", { name: "屏幕更多操作", exact: true }).click();
  await expect(page.getByRole("region", { name: "屏幕更多操作", exact: true })).toHaveCount(0);
  await page.mouse.move(200, 400);
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/, { timeout: 5000 });

  // Ctrl+Alt+Shift+Esc still releases control cleanly without conflicting with the toolbar shortcut.
  await page.keyboard.press("Control+Alt+Shift+Escape");
  await page.keyboard.press("Control+Alt+Shift+KeyT");
  await expect(page.getByRole("button", { name: "开始控制", exact: true })).toBeEnabled();
});

test("hovering over the fullscreen island stays open after clicking Start control until pointer leaves", async ({ page }) => {
  await page.getByRole("button", { name: "全屏", exact: true }).click();
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);

  const startBtn = page.getByRole("button", { name: "开始控制", exact: true });
  await startBtn.hover();
  await startBtn.click();
  await expect(page.getByRole("button", { name: "停止控制", exact: true })).toBeVisible();

  // Keep pointer parked on .screen-chrome beyond the 2.4s auto-hide delay.
  await page.waitForTimeout(2800);
  await expect(page.locator(".screen-chrome")).not.toHaveClass(/screen-chrome-hidden/);
  await expect(page.getByRole("button", { name: "停止控制", exact: true })).toBeVisible();

  // Moving the pointer off .screen-chrome onto the canvas allows auto-hide to complete.
  await page.mouse.move(200, 400);
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/, { timeout: 5000 });
});

test("openChromeImmediate auto-hides after pull-tab click with immediate move-away, reduced-motion top-edge click, and Ctrl+Alt+Shift+T", async ({ page }) => {
  await page.getByRole("button", { name: "全屏", exact: true }).click();
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);

  // 1. Collapse, click pull-tab handle and move onto canvas before the 160ms slide-in completes.
  await page.getByRole("button", { name: "隐藏屏幕工具栏", exact: true }).click();
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/);
  const revealBtn = page.getByRole("button", { name: "显示屏幕工具栏", exact: true });
  const box = (await revealBtn.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.move(200, 400);
  await expect(page.locator(".screen-chrome")).not.toHaveClass(/screen-chrome-hidden/);
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/, { timeout: 5000 });

  // 2. Under prefers-reduced-motion: reduce, clicking the top 0-7px of .screen-reveal and moving away auto-hides.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const reducedBox = (await revealBtn.boundingBox())!;
  await page.mouse.click(reducedBox.x + reducedBox.width / 2, reducedBox.y + 3);
  await page.mouse.move(200, 3);
  await expect(page.locator(".screen-chrome")).not.toHaveClass(/screen-chrome-hidden/);
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/, { timeout: 5000 });
  await page.emulateMedia({ reducedMotion: "no-preference" });

  // 3. Pressing Ctrl+Alt+Shift+T while pointer and focus stay on canvas auto-hides cleanly.
  await page.locator("canvas").focus();
  await page.mouse.move(200, 400);
  await page.keyboard.press("Control+Alt+Shift+KeyT");
  await expect(page.locator(".screen-chrome")).not.toHaveClass(/screen-chrome-hidden/);
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/, { timeout: 5000 });
});

test("keyboard activation of the collapsed pull-tab handle moves focus into .screen-chrome and pauses auto-hide", async ({ page }) => {
  await page.getByRole("button", { name: "全屏", exact: true }).click();
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);

  await page.getByRole("button", { name: "隐藏屏幕工具栏", exact: true }).click();
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/);
  await page.mouse.move(200, 400);

  const revealBtn = page.getByRole("button", { name: "显示屏幕工具栏", exact: true });
  await revealBtn.focus();
  await page.keyboard.press("Enter");

  await expect(page.locator(".screen-chrome")).not.toHaveClass(/screen-chrome-hidden/);
  const focusInfo = await page.evaluate(() => {
    const active = document.activeElement;
    const chrome = document.querySelector(".screen-chrome");
    return {
      tag: active?.tagName ?? null,
      inChrome: !!(active && chrome?.contains(active)),
      isBody: active === document.body,
    };
  });
  expect(focusInfo.isBody).toBe(false);
  expect(focusInfo.inChrome).toBe(true);

  // Auto-hide stays paused while keyboard focus remains inside .screen-chrome.
  await page.waitForTimeout(2800);
  await expect(page.locator(".screen-chrome")).not.toHaveClass(/screen-chrome-hidden/);

  // Collapsing via shortcut restores focus cleanly to the canvas.
  await page.keyboard.press("Control+Alt+Shift+KeyT");
  await expect(page.locator(".screen-chrome")).toHaveClass(/screen-chrome-hidden/);
  const activeTagAfterCollapse = await page.evaluate(() => document.activeElement?.tagName ?? null);
  expect(activeTagAfterCollapse).toBe("CANVAS");
});
