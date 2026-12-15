import { expect, test } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";

test.use({ serviceWorkers: "block" });

const maxCompactWidth = 760;
const expandPaletteLabels = {
  zh: "展开左侧会话栏",
  en: "Expand left sessions panel",
  ja: "左セッションパネルを展開",
} as const;

test.describe("Team work command bar", () => {
  let server: Awaited<ReturnType<typeof createServer>>;
  let baseUrl = "";

  test.beforeAll(async () => {
    server = await createServer({
      optimizeDeps: { entries: ["e2e/fixtures/teamwork-canvas.tsx"] },
      server: { port: 0, host: "127.0.0.1", hmr: false },
    });
    await server.listen();
    baseUrl = `${server.resolvedUrls!.local[0]}e2e/fixtures/teamwork-canvas.html`;
  });

  test.afterAll(async () => {
    await server.close();
  });

  for (const [width, theme, palette] of [[1280, "light", "mono"], [700, "light", "sage"], [390, "dark", "ocean"]] as const) {
    test(`keeps primary actions aligned and legible on hover (${width}px)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 820 });
      await page.goto(`${baseUrl}?pastGoals=1&theme=${theme}&palette=${palette}`);
      const bar = page.locator(".teamwork-command-bar");
      const history = bar.locator(".teamwork-past-goals-btn");
      const start = bar.locator(".teamwork-command-row > .is-primary");
      await expect(history).toBeVisible();
      await expect(start).toBeEnabled();
      for (const mode of ["manual", "watch"]) {
        await bar.locator("select").first().selectOption(mode);
        await start.hover();
        const [left, right] = await Promise.all([history.boundingBox(), start.boundingBox()]);
        expect(left!.height).toBe(width <= maxCompactWidth ? 32 : 36);
        expect(right!.height).toEqual(left!.height);
        expect(right!.y).toBeCloseTo(left!.y, 1);
        const tokens = await start.evaluate(el => {
          const css = getComputedStyle(el);
          const swatch = document.createElement("span").style;
          const rgb = (key: string) => {
            swatch.color = css.getPropertyValue(key);
            return swatch.color;
          };
          return { hover: rgb("--primary-hover"), ink: rgb("--on-primary") };
        });
        await expect(start).toHaveCSS("background-color", tokens.hover);
        await expect(start).toHaveCSS("border-top-color", tokens.hover);
        await expect(start).toHaveCSS("color", tokens.ink);
      }
    });
  }

  // Keep the conversation panel open to exercise the narrowest command bar.
  for (const [lang, width] of [["zh", 1440], ["en", 1440], ["zh", 900], ["en", 900], ["zh", 768], ["en", 768], ["zh", 700], ["en", 700]] as const) {
    test(`run settings show their whole choice (${lang}, ${width}px)`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${baseUrl}?seeded=1&idle=1${lang === "en" ? "&lang=en" : ""}`);
      await expect(page.locator(".teamwork-node")).toHaveCount(4);
      const bar = page.locator(".teamwork-command-bar");
      const palette = page.getByRole("complementary", {
        name: lang === "en" ? "Network conversations and Bots" : "网络会话与 Bot 列表",
        exact: true,
      });
      if (width <= maxCompactWidth) {
        await expect(palette).toBeHidden();
        await page.getByRole("button", { name: expandPaletteLabels[lang], exact: true }).click();
      }
      await expect(palette).toBeVisible();
      const selects = bar.locator("select");
      await expect(selects).toHaveCount(2);
      for (const select of await selects.all()) {
        await expect(select).toBeEnabled();
        for (const value of await select.locator("option").evaluateAll(options => options.map(option => (option as HTMLOptionElement).value))) {
          await select.selectOption(value);
          const room = await select.evaluate((el: HTMLSelectElement) => {
            const style = getComputedStyle(el);
            const context = document.createElement("canvas").getContext("2d")!;
            context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
            // The menu arrow sits in the right padding; the text must fit beside it.
            const needed = context.measureText(el.options[el.selectedIndex]!.text).width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
            return Math.round(el.clientWidth - needed);
          });
          expect(room, `${lang} ${value}`).toBeGreaterThanOrEqual(0);
        }
      }
      // The bar stays inside the canvas and never overlaps zoom controls or minimap.
      const barBox = (await bar.boundingBox())!;
      for (const select of await selects.all()) {
        const box = (await select.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(barBox.x);
        expect(box.x + box.width).toBeLessThanOrEqual(barBox.x + barBox.width + 0.5);
      }
      const zoom = page.locator(".teamwork-zoom-pill");
      const minimap = page.locator(".teamwork-minimap");
      if (width <= maxCompactWidth) {
        await expect(zoom).toBeHidden();
        await expect(minimap).toBeHidden();
      } else {
        await expect(zoom).toBeVisible();
        await expect(minimap).toBeVisible();
        const zoomBox = (await zoom.boundingBox())!;
        const minimapBox = (await minimap.boundingBox())!;
        expect(zoomBox.y + zoomBox.height, `${lang} ${width}px zoom pill clears command bar`).toBeLessThanOrEqual(barBox.y + 0.5);
        expect(minimapBox.y + minimapBox.height, `${lang} ${width}px minimap clears command bar`).toBeLessThanOrEqual(barBox.y + 0.5);
      }
      await bar.screenshot({ path: info.outputPath("command-bar.png") });
    });
  }

  for (const [lang, width, height] of [
    ["zh", 768, 900], ["en", 768, 900], ["zh", 700, 900], ["en", 700, 900], ["zh", 390, 844], ["en", 390, 844],
  ] as const) {
    const compact = width <= maxCompactWidth;
    const overlayBehavior = compact ? "hides canvas overlays" : "keeps canvas overlays clear";
    test(`wrapped command bar ${overlayBehavior} (${lang}, ${width}px)`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto(`${baseUrl}?layout=row${lang === "en" ? "&lang=en" : ""}`);
      await expect(page.locator(".teamwork-node")).toHaveCount(3);
      const topBar = page.locator(".teamwork-topbar");
      const bar = page.locator(".teamwork-command-bar");
      const zoom = page.locator(".teamwork-zoom-pill");
      const zoomIn = zoom.getByRole("button", { name: lang === "en" ? "Zoom in" : "放大画布", exact: true });
      const zoomOut = zoom.getByRole("button", { name: lang === "en" ? "Zoom out" : "缩小画布", exact: true });
      const minimap = page.locator(".teamwork-minimap");
      if (compact) {
        await expect(topBar.getByRole("button", { name: expandPaletteLabels[lang], exact: true })).toBeVisible();
      }
      const goal = bar.locator(".teamwork-goal-input");
      const run = bar.locator(".teamwork-command-row .teamwork-btn.is-primary");
      const policySelect = bar.locator("select").nth(1);
      await expect(policySelect).toBeEnabled();
      for (const value of await policySelect.locator("option").evaluateAll(options => options.map(option => (option as HTMLOptionElement).value))) {
        await policySelect.selectOption(value);
        await expect(policySelect).toHaveValue(value);
        const goalBox = (await goal.boundingBox())!;
        const runBox = (await run.boundingBox())!;
        expect(goalBox.y + goalBox.height, "goal and run button are on separate rows").toBeLessThanOrEqual(runBox.y + 0.5);
        if (compact) {
          await expect(zoom).toBeHidden();
          await expect(minimap).toBeHidden();
        } else {
          await expect(zoomIn).toBeVisible();
          await expect(zoomOut).toBeVisible();
          await expect(minimap).toBeVisible();
          // ResizeObserver updates the overlay offsets after the bar changes height.
          await expect.poll(async () => {
            const topBox = (await topBar.boundingBox())!;
            const barBox = (await bar.boundingBox())!;
            const overlayBoxes = await Promise.all([zoom, zoomIn, zoomOut, minimap].map(locator => locator.boundingBox()));
            return Math.max(...overlayBoxes.map(box => box
              ? Math.max(topBox.y + topBox.height - box.y, box.y + box.height - barBox.y)
              : Infinity));
          }, { message: `${lang} ${width}px ${value} overlays clear both bars` }).toBeLessThanOrEqual(0.5);
        }
      }
      if (!compact) {
        const world = page.locator(".teamwork-canvas-world");
        const canvasScale = () => world.evaluate(el => new DOMMatrixReadOnly(getComputedStyle(el).transform).a);
        const initialScale = await canvasScale();
        await zoomIn.click();
        await expect.poll(canvasScale).toBeCloseTo(initialScale + 0.1);
        await zoomOut.click();
        await expect.poll(canvasScale).toBeCloseTo(initialScale);
      }
    });
  }

  for (const [lang, width, height, pastLabel, watchLabel, reuseLabel, sheetFillLabel, sheetRunLabel, sheetHint] of [
    ["zh", 1280, 820, "历史目标", "监听流", "填入目标", "填入", "记录", "点一条填入目标框"],
    ["en", 1280, 820, "Past goals", "Watch run", "Use goal", "Fill", "Run", "Tap to fill goal"],
    ["ja", 1280, 820, "過去の目標", "監視フロー", "目標を入力", "入力", "記録", "タップで目標を入力"],
    ["zh", 390, 780, "历史目标", "监听流", "填入目标", "填入", "记录", "点一条填入目标框"],
    ["en", 390, 780, "Past goals", "Watch run", "Use goal", "Fill", "Run", "Tap to fill goal"],
    ["ja", 390, 780, "過去の目標", "監視フロー", "目標を入力", "入力", "記録", "タップで目標を入力"],
    ["zh", 320, 667, "历史目标", "监听流", "填入目标", "填入", "记录", "点一条填入目标框"],
  ] as const) {
    test(`shows latest run goal, reuses a past goal, stays inside stage, and keeps drawer history readable (${lang}, ${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto(`${baseUrl}?pastGoals=1${lang === "zh" ? "" : `&lang=${lang}`}`);
      const isMobile = width <= maxCompactWidth;
      if (isMobile) {
        await expect(page.getByRole("button", { name: expandPaletteLabels[lang], exact: true })).toBeVisible();
      }
      const stage = page.locator(".teamwork-stage-wrap");
      const bar = page.locator(".teamwork-command-bar");
      const latestToggle = bar.locator(".teamwork-latest-goal-toggle");
      const latestReuse = bar.locator(".teamwork-latest-goal-reuse");
      await expect(latestToggle).toBeVisible();
      await expect(latestToggle).toContainText("整理本周所有发布说明");
      await expect(latestToggle).toHaveAttribute("aria-expanded", "false");
      // Toggle button must not hide its goal text behind an overriding aria-label.
      expect(await latestToggle.getAttribute("aria-label")).toBeNull();
      // Reuse button accessible name must match its visible label (WCAG 2.5.3).
      expect(await latestReuse.getAttribute("aria-label")).toBeNull();
      await expect(latestReuse).toHaveText(reuseLabel);

      // On desktop, minimap and zoom pill must stay cleanly above the command bar.
      if (width >= 1280) {
        const barBox = (await bar.boundingBox())!;
        const zoomBox = (await page.locator(".teamwork-zoom-pill").boundingBox())!;
        const minimapBox = (await page.locator(".teamwork-minimap").boundingBox())!;
        expect(zoomBox.y + zoomBox.height).toBeLessThanOrEqual(barBox.y + 0.5);
        expect(minimapBox.y + minimapBox.height).toBeLessThanOrEqual(barBox.y + 0.5);
      }

      // Clicking the latest-goal quick reuse button copies the latest goal into the editor.
      const input = bar.locator(".teamwork-goal-input");
      await latestReuse.click();
      await expect(input).toHaveValue("整理本周所有发布说明，核对回归清单并生成中英文更新日志\n补充边界说明与回滚验证步骤");
      await input.fill("");

      // Clicking the latest goal strip expands the full multi-line goal in a sibling body while keeping the chevron on the header row.
      await latestToggle.click();
      await expect(latestToggle).toHaveAttribute("aria-expanded", "true");
      const latestBody = bar.locator(".teamwork-latest-goal-body");
      await expect(latestBody).toBeVisible();
      await expect(latestBody).toContainText("补充边界说明与回滚验证步骤");
      const headerBox = (await bar.locator(".teamwork-latest-goal-header").boundingBox())!;
      const chevronBox = (await bar.locator(".teamwork-latest-goal-chevron").boundingBox())!;
      expect(chevronBox.y).toBeGreaterThanOrEqual(headerBox.y - 1);
      expect(chevronBox.y + chevronBox.height).toBeLessThanOrEqual(headerBox.y + headerBox.height + 1);

      // Opening "Past goals" shows all 3 runs: upward popover above bar on desktop, half-screen bottom sheet on mobile.
      const historyBtn = bar.locator(".teamwork-past-goals-btn");
      await expect(historyBtn).toContainText(pastLabel);
      await historyBtn.click();
      const popover = isMobile
        ? page.locator(".teamwork-past-goals-popover")
        : bar.locator(".teamwork-past-goals-popover");
      await expect(popover).toBeVisible();
      await expect(popover.locator(".teamwork-past-goals-header")).toContainText(`${pastLabel} (3)`);
      await expect(popover.locator(".teamwork-past-goal-item")).toHaveCount(3);
      await expect(popover).toContainText(watchLabel);

      const stageBox = (await stage.boundingBox())!;
      const popoverBox = (await popover.boundingBox())!;
      expect(popoverBox.y, "popover top inside stage").toBeGreaterThanOrEqual(stageBox.y - 0.5);
      expect(popoverBox.y + popoverBox.height, "popover bottom inside stage").toBeLessThanOrEqual(stageBox.y + stageBox.height + 0.5);

      if (isMobile) {
        await expect(popover).toHaveClass(/is-bottom-sheet/);
        await expect(popover).toHaveAttribute("role", "dialog");
        await expect(popover).toHaveAttribute("aria-modal", "true");
        await expect(popover.locator(".teamwork-sheet-handle")).toBeVisible();
        await expect(popover.locator(".teamwork-past-goals-hint")).toHaveText(sheetHint);
        await expect(popover.locator(".teamwork-past-goal-action.is-primary").first()).toContainText(sheetFillLabel);
        await expect(popover.locator(".teamwork-past-goal-action").nth(1)).toContainText(sheetRunLabel);

        const backdrop = page.locator(".teamwork-past-goals-backdrop");
        await expect(backdrop).toBeVisible();

        // Anchored to the viewport bottom at full width with ~half-screen height so upper canvas stays visible.
        expect(popoverBox.x, "sheet flush to left edge").toBeLessThanOrEqual(0.5);
        expect(popoverBox.width, "sheet spans viewport width").toBeGreaterThanOrEqual(width - 0.5);
        expect(Math.abs((popoverBox.y + popoverBox.height) - height), "sheet flush to bottom edge").toBeLessThanOrEqual(1);
        expect(popoverBox.height, "sheet capped around half screen").toBeLessThanOrEqual(height * 0.58 + 1);
        expect(popoverBox.height, "sheet has substantial drawer height").toBeGreaterThanOrEqual(height * 0.35);
        const visibleUpperCanvas = popoverBox.y - stageBox.y;
        expect(visibleUpperCanvas / stageBox.height, "upper canvas remains visible above bottom sheet").toBeGreaterThanOrEqual(0.38);

        // Tapping the upper canvas scrim closes the bottom sheet cleanly and restores focus.
        await page.mouse.click(width / 2, stageBox.y + visibleUpperCanvas / 2);
        await expect(popover).toBeHidden();
        await expect(backdrop).toHaveCount(0);
        await expect(historyBtn).toBeFocused();

        // Re-open and verify Escape also closes the sheet and restores focus.
        await historyBtn.click();
        await expect(popover).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(popover).toBeHidden();
        await expect(historyBtn).toBeFocused();

        // Re-open for the remaining selection / drawer checks.
        await historyBtn.click();
        await expect(popover).toBeVisible();
      } else {
        await expect(page.locator(".teamwork-past-goals-backdrop")).toHaveCount(0);
        await expect(popover).not.toHaveClass(/is-bottom-sheet/);
      }

      const hitChecks = await popover.evaluate(pop => {
        const closeBtn = pop.querySelector(".teamwork-past-goals-header button");
        const firstAction = pop.querySelector(".teamwork-past-goal-action");
        const hitInside = (el: Element | null) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return Boolean(hit && pop.contains(hit));
        };
        return { closeHit: hitInside(closeBtn), actionHit: hitInside(firstAction) };
      });
      expect(hitChecks).toEqual({ closeHit: true, actionHit: true });

      // Pick the second run ("梳理跨主机权限边界测试用例") to fill the goal box and edit it.
      await popover.locator(".teamwork-past-goal-pick").nth(1).click();
      await expect(popover).toBeHidden();
      await expect(input).toHaveValue("梳理跨主机权限边界测试用例");
      await input.fill("梳理跨主机权限边界测试用例（补充回归）");
      await expect(input).toHaveValue("梳理跨主机权限边界测试用例（补充回归）");

      // Re-open dropdown and inspect the first run in the drawer; history must sit above per-node outputs with readable goal widths.
      await historyBtn.click();
      await popover.locator(".teamwork-past-goal-action").nth(1).click();
      const drawer = page.locator(".teamwork-drawer");
      await expect(drawer).toBeVisible();
      const drawerMetrics = await drawer.evaluate(el => {
        const historyEl = el.querySelector(".teamwork-drawer-history");
        const cards = el.querySelectorAll(".teamwork-audit-card");
        const firstCard = cards[0];
        const rows = Array.from(el.querySelectorAll(".teamwork-drawer-history-item")).map(item => {
          const itemRect = item.getBoundingClientRect();
          const row = item.querySelector(".teamwork-drawer-history-row");
          const rowRect = row?.getBoundingClientRect();
          const goalRect = row?.querySelector(".teamwork-drawer-history-goal")?.getBoundingClientRect();
          return {
            rowWidth: rowRect?.width ?? 0,
            goalWidth: goalRect?.width ?? 0,
            goalHeight: goalRect?.height ?? 0,
            goalOverflowRight: goalRect && rowRect ? goalRect.right - rowRect.right : 0,
            goalClippedBottom: goalRect ? goalRect.bottom - itemRect.bottom : 0,
          };
        });
        return {
          historyTop: historyEl?.getBoundingClientRect().top ?? -1,
          firstCardTop: firstCard?.getBoundingClientRect().top ?? -1,
          rows,
        };
      });
      expect(drawerMetrics.historyTop).toBeGreaterThanOrEqual(0);
      if (drawerMetrics.firstCardTop >= 0) {
        expect(drawerMetrics.historyTop).toBeLessThan(drawerMetrics.firstCardTop);
      }
      expect(drawerMetrics.rows).toHaveLength(3);
      for (const row of drawerMetrics.rows) {
        expect(row.goalWidth).toBeGreaterThanOrEqual(80);
        expect(row.goalHeight).toBeGreaterThanOrEqual(12);
        expect(row.goalOverflowRight).toBeLessThanOrEqual(1);
        expect(row.goalClippedBottom).toBeLessThanOrEqual(1);
      }
    });
  }

  test("keeps expanded long latest goal scrollable outside button and bounds popover on short 1280x720 desktop", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`${baseUrl}?pastGoals=long&lang=en`);
    const stage = page.locator(".teamwork-stage-wrap");
    const bar = page.locator(".teamwork-command-bar");
    const latestToggle = bar.locator(".teamwork-latest-goal-toggle");
    await expect(latestToggle).toBeVisible();
    await latestToggle.click();
    await expect(latestToggle).toHaveAttribute("aria-expanded", "true");

    const latestBody = bar.locator(".teamwork-latest-goal-body");
    await expect(latestBody).toBeVisible();
    const scrollInfo = await latestBody.evaluate(el => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      insideButton: Boolean(el.closest("button")),
    }));
    expect(scrollInfo.insideButton).toBe(false);
    expect(scrollInfo.scrollHeight).toBeGreaterThan(scrollInfo.clientHeight);

    // Clicking inside the scrollable goal body / scrollbar region must not collapse the latest goal.
    const bodyBox = (await latestBody.boundingBox())!;
    await page.mouse.click(bodyBox.x + bodyBox.width - 4, bodyBox.y + bodyBox.height / 2);
    await expect(latestToggle).toHaveAttribute("aria-expanded", "true");

    // Opening past goals from expanded state must stay inside stage bounds.
    await bar.locator(".teamwork-past-goals-btn").click();
    const popover = bar.locator(".teamwork-past-goals-popover");
    await expect(popover).toBeVisible();
    const stageBox = (await stage.boundingBox())!;
    const popoverBox = (await popover.boundingBox())!;
    expect(popoverBox.y).toBeGreaterThanOrEqual(stageBox.y - 0.5);

    // Goal text inside <button class="teamwork-past-goal-pick"> must not nest its own scroll container.
    const nestedScrollableCount = await popover.locator(".teamwork-past-goal-pick .teamwork-past-goal-text").evaluateAll(
      els => els.filter(el => {
        const overflowY = getComputedStyle(el).overflowY;
        return overflowY === "auto" || overflowY === "scroll";
      }).length,
    );
    expect(nestedScrollableCount).toBe(0);

    // Even with a tall multi-line draft in the textarea, opening the popover keeps it inside the stage.
    await popover.locator(".teamwork-past-goals-header button").click();
    await expect(popover).toBeHidden();
    await bar.locator(".teamwork-goal-input").fill(Array.from({ length: 8 }, (_, i) => `Draft line ${i + 1}`).join("\n"));
    await bar.locator(".teamwork-past-goals-btn").click();
    await expect(popover).toBeVisible();
    const tallPopoverBox = (await popover.boundingBox())!;
    expect(tallPopoverBox.y).toBeGreaterThanOrEqual(stageBox.y - 0.5);
  });

  for (const [width, height] of [[1280, 820], [768, 820], [390, 780]] as const) {
    test(`stacks past-goals popover above open node inspector and delivers clicks (${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto(`${baseUrl}?pastGoals=1`);
      if (width <= maxCompactWidth) {
        await expect(page.getByRole("button", { name: expandPaletteLabels.zh, exact: true })).toBeVisible();
      }
      // Select a node to open the node inspector.
      await page.locator(".teamwork-node").first().focus();
      const inspector = page.locator(".teamwork-inspector");
      await expect(inspector).toBeVisible();

      const bar = page.locator(".teamwork-command-bar");
      await bar.locator(".teamwork-past-goals-btn").click();
      const popover = page.locator(".teamwork-past-goals-popover");
      await expect(popover).toBeVisible();

      const topmost = await popover.evaluate(pop => {
        const closeBtn = pop.querySelector(".teamwork-past-goals-header button");
        const primaryAction = pop.querySelector(".teamwork-past-goal-action.is-primary");
        const isTop = (el: Element | null) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return Boolean(hit && pop.contains(hit));
        };
        return { closeTop: isTop(closeBtn), primaryTop: isTop(primaryAction) };
      });
      expect(topmost).toEqual({ closeTop: true, primaryTop: true });

      // Clicking "填入目标" must fill the goal input rather than hitting the inspector underneath.
      await popover.locator(".teamwork-past-goal-action.is-primary").first().click();
      await expect(popover).toBeHidden();
      await expect(bar.locator(".teamwork-goal-input")).toHaveValue(
        "整理本周所有发布说明，核对回归清单并生成中英文更新日志\n补充边界说明与回滚验证步骤",
      );
    });
  }

  for (const [width, height] of [[1024, 820], [900, 820]] as const) {
    test(`wraps command row cleanly when palette and audit drawer narrow the stage (${width}x${height} en)`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto(`${baseUrl}?pastGoals=1&lang=en`);
      const bar = page.locator(".teamwork-command-bar");
      await bar.locator("select").first().selectOption("watch");
      await bar.locator(".teamwork-past-goals-btn").click();
      await bar.locator(".teamwork-past-goal-action").nth(1).click();
      await expect(page.locator(".teamwork-drawer")).toBeVisible();

      const barBox = (await bar.boundingBox())!;
      const inputBox = (await bar.locator(".teamwork-goal-input").boundingBox())!;
      const historyBox = (await bar.locator(".teamwork-past-goals-btn").boundingBox())!;
      const runBox = (await bar.locator(".teamwork-command-row .teamwork-btn.is-primary").boundingBox())!;

      expect(inputBox.width).toBeGreaterThanOrEqual(120);
      for (const box of [inputBox, historyBox, runBox]) {
        expect(box.x).toBeGreaterThanOrEqual(barBox.x - 0.5);
        expect(box.x + box.width).toBeLessThanOrEqual(barBox.x + barBox.width + 0.5);
      }
      // Goal input and Past goals button must not overlap.
      const horizontallyDisjoint = inputBox.x + inputBox.width <= historyBox.x + 0.5 || historyBox.x + historyBox.width <= inputBox.x + 0.5;
      const verticallyDisjoint = inputBox.y + inputBox.height <= historyBox.y + 0.5 || historyBox.y + historyBox.height <= inputBox.y + 0.5;
      expect(horizontallyDisjoint || verticallyDisjoint).toBe(true);
    });
  }

  for (const [lang, currentLabel, viewLabel] of [
    ["zh", "当前目标", "查看运行"],
    ["en", "Current goal", "View run"],
  ] as const) {
    test(`shows active run label and disables goal reuse while running (${lang})`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 820 });
      await page.goto(`${baseUrl}?pastGoals=active${lang === "zh" ? "" : `&lang=${lang}`}`);
      const bar = page.locator(".teamwork-command-bar");
      const latestBar = bar.locator(".teamwork-latest-goal-bar");
      await expect(latestBar).toBeVisible();
      await expect(latestBar).toContainText(currentLabel);
      await expect(latestBar).toContainText("正在执行当前跨主机发布回归任务");
      await expect(bar.locator(".teamwork-latest-goal-reuse")).toHaveCount(0);

      await bar.locator(".teamwork-past-goals-btn").click();
      const popover = bar.locator(".teamwork-past-goals-popover");
      await expect(popover).toBeVisible();
      await expect(popover.locator(".teamwork-past-goal-action.is-primary")).toHaveCount(0);
      const pickStates = await popover.locator(".teamwork-past-goal-pick").evaluateAll(
        els => els.map(el => (el as HTMLButtonElement).disabled),
      );
      expect(pickStates.length).toBeGreaterThan(0);
      expect(pickStates.every(Boolean)).toBe(true);

      // Inspecting a run in the drawer still works while running.
      await popover.getByRole("button", { name: viewLabel }).first().click();
      await expect(page.locator(".teamwork-drawer")).toBeVisible();
    });
  }
});
