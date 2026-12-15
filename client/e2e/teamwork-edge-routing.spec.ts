import { expect, test } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";

test.use({ serviceWorkers: "block", viewport: { width: 1440, height: 1000 } });

type Rect = { left: number; top: number; right: number; bottom: number };

test.describe("Team work edges", () => {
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

  test("one kind of connection gets one name: every fan-out branch is 并行分发 and every fan-in input is 多路汇聚", async ({ page }) => {
    // The fixture saves all eight edges as handoffs.
    await page.goto(`${baseUrl}?layout=fan`);
    const pills = page.locator(".teamwork-edge-pill");
    await expect(pills).toHaveCount(8);
    await expect(pills.filter({ hasText: "并行分发" })).toHaveCount(4);
    await expect(pills.filter({ hasText: "多路汇聚" })).toHaveCount(4);
    await expect(pills.filter({ hasText: "串联交接" })).toHaveCount(0);
    // The relation menu offers the connection-derived name or a review loop.
    await pills.filter({ hasText: "并行分发" }).first().click();
    const relation = page.getByRole("region", { name: "连线任务安排" }).getByRole("combobox", { name: "会话关系" });
    await expect(relation.locator("option")).toHaveText(["并行分发（按连线自动判断）", "审查回路"]);
    await expect(relation).toHaveValue("auto");
  });

  for (const end of ["release outside the stage", "cancel"]) {
    test(`card drag previews attached edges until ${end}`, async ({ page }) => {
      await page.goto(`${baseUrl}?layout=row`);
      const card = page.locator('.teamwork-node[data-node-id="b"]');
      const skipEdge = page.locator('.teamwork-edge-group[data-from="c"][data-to="a"] .teamwork-edge-path');
      const skipLabel = page.locator(".teamwork-edge-pill").last();
      const labelPosition = () => skipLabel.evaluate(label => [label.style.left, label.style.top]);
      await expect(skipEdge).toHaveAttribute("d", /[CQ]/);
      const initialPath = await skipEdge.getAttribute("d");
      const initialLabel = await labelPosition();
      const header = (await card.locator(".teamwork-node-head").boundingBox())!;
      const x = header.x + 30;
      const y = header.y + 8;
      await page.mouse.move(x, y);
      await page.mouse.down();
      for (const dy of [65, 160, 240]) {
        const oldTop = await card.evaluate(element => element.style.top);
        await page.mouse.move(x, y + dy);
        await expect.poll(() => card.evaluate(element => element.style.top)).not.toBe(oldTop);
        expect(await skipEdge.getAttribute("d")).toBe(initialPath);
        expect(await labelPosition()).toEqual(initialLabel);
        // Check both the outgoing start and the incoming arrow on the moving card.
        const portDistances = await card.evaluate(element => {
          const ports = [...element.querySelectorAll(".teamwork-port")].map(port => port.getBoundingClientRect());
          return [...document.querySelectorAll<SVGPathElement>(
            '.teamwork-edge-group[data-from="b"] .teamwork-edge-path, .teamwork-edge-group[data-to="b"] .teamwork-edge-path',
          )].map(path => {
            const outgoing = path.parentElement!.getAttribute("data-from") === "b";
            const point = path.getPointAtLength(outgoing ? 0 : path.getTotalLength()).matrixTransform(path.getScreenCTM()!);
            return Math.min(...ports.map(port => Math.abs(
              Math.hypot(point.x - port.x - port.width / 2, point.y - port.y - port.height / 2) - port.width / 2,
            )));
          });
        });
        expect(portDistances).toHaveLength(2);
        for (const distance of portDistances) expect(distance).toBeLessThan(3);
      }
      if (end === "cancel") {
        await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointercancel")));
      } else {
        await page.mouse.move(2, 2);
      }
      await page.mouse.up();
      // With B out of the way, the full layout can now route C→A in a straight line.
      await expect(skipEdge).toHaveAttribute("d", /^M [^A-Z]+ L [^A-Z]+$/);
      expect(await labelPosition()).not.toEqual(initialLabel);
    });
  }

  test("an edge's ends can be moved to the sides the owner picks, and back to auto", async ({ page }, info) => {
    await page.goto(`${baseUrl}?layout=review`);
    const loop = page.locator('.teamwork-edge-group[data-from="c"][data-to="b"] .teamwork-edge-path');
    await expect(loop).toHaveAttribute("d", /[CLQ]/);
    await page.waitForTimeout(300);
    await page.mouse.move(2, 2);
    // Which port circle each end of the review loop touches.
    const ends = () => loop.evaluate(path => {
      const element = path as SVGPathElement;
      const matrix = element.getScreenCTM()!;
      const total = element.getTotalLength();
      const at = (length: number) => {
        const p = element.getPointAtLength(length);
        return { x: matrix.a * p.x + matrix.c * p.y + matrix.e, y: matrix.b * p.x + matrix.d * p.y + matrix.f };
      };
      const nearest = (nodeId: string, p: { x: number; y: number }) => {
        const ports = [...document.querySelectorAll<HTMLElement>(`.teamwork-node[data-node-id="${nodeId}"] .teamwork-port`)].map(port => {
          const r = port.getBoundingClientRect();
          return { side: port.className.match(/teamwork-port-(top|right|bottom|left)/)![1]!, gap: Math.hypot((r.left + r.right) / 2 - p.x, (r.top + r.bottom) / 2 - p.y) - r.width / 2 };
        });
        return ports.sort((a, b) => a.gap - b.gap)[0]!;
      };
      return { from: nearest("c", at(0)), to: nearest("b", at(total)) };
    });
    const autoPath = await loop.getAttribute("d");
    await page.screenshot({ path: info.outputPath("review-auto.png") });

    await page.locator(".teamwork-edge-pill").filter({ hasText: "审查回路" }).click();
    const inspector = page.getByRole("region", { name: "连线任务安排" });
    const start = inspector.getByRole("combobox", { name: "起点位置" });
    const end = inspector.getByRole("combobox", { name: "终点位置" });
    await expect(start).toHaveValue("auto");
    await expect(end).toHaveValue("auto");
    await expect(start.locator("option")).toHaveText(["自动", "上方", "右侧", "下方", "左侧"]);
    // Both horizontal sides, so at least one differs from the router's choice.
    for (const side of ["right", "left"] as const) {
      await start.selectOption(side);
      await end.selectOption(side);
      await expect.poll(async () => {
        const now = await ends();
        return [now.from.side, now.to.side, Math.abs(now.from.gap) < 2, Math.abs(now.to.gap) < 3];
      }).toEqual([side, side, true, true]);
      await page.mouse.move(2, 2);
      await page.screenshot({ path: info.outputPath(`review-${side}.png`) });
    }

    // Back to auto, the router chooses both sides again.
    await start.selectOption("auto");
    await end.selectOption("auto");
    await expect.poll(() => loop.getAttribute("d")).toBe(autoPath);
  });

  for (const layout of ["row", "stack", "fan", "ring", "review"]) {
    test(`${layout}: every edge joins two port circles, passes no other card, and its label covers nothing`, async ({ page }, info) => {
      await page.goto(`${baseUrl}?layout=${layout}`);
      await expect(page.locator(".teamwork-node").first()).toBeVisible();
      await expect.poll(() => page.locator(".teamwork-edge-group").count()).toBeGreaterThan(2);
      // Let the measured card sizes settle into the edge layout.
      await page.waitForTimeout(300);
      await page.mouse.move(2, 2);
      const report = await page.evaluate(() => {
        const rect = (el: Element) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
        };
        const nodes = new Map<string, { box: Rect; ports: Array<{ x: number; y: number; r: number }> }>();
        for (const el of document.querySelectorAll<HTMLElement>(".teamwork-node[data-node-id]")) {
          nodes.set(el.dataset.nodeId!, {
            box: rect(el),
            ports: [...el.querySelectorAll(".teamwork-port")].map(port => {
              const r = port.getBoundingClientRect();
              return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2, r: r.width / 2 };
            }),
          });
        }
        const edges = [...document.querySelectorAll<SVGGElement>(".teamwork-edge-group")].map(group => {
          const path = group.querySelector<SVGPathElement>(".teamwork-edge-path")!;
          const matrix = path.getScreenCTM()!;
          const total = path.getTotalLength();
          const points: Array<{ x: number; y: number }> = [];
          for (let i = 0; i <= 120; i++) {
            const p = path.getPointAtLength((total * i) / 120);
            points.push({ x: matrix.a * p.x + matrix.c * p.y + matrix.e, y: matrix.b * p.x + matrix.d * p.y + matrix.f });
          }
          return { from: group.dataset.from!, to: group.dataset.to!, points };
        });
        const pills = [...document.querySelectorAll(".teamwork-edge-pill")].map(rect);
        return { nodes: [...nodes.entries()], edges, pills };
      });
      const nodes = new Map(report.nodes);
      const inside = (p: { x: number; y: number }, r: Rect) => p.x > r.left && p.x < r.right && p.y > r.top && p.y < r.bottom;
      const overlap = (a: Rect, b: Rect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      for (const edge of report.edges) {
        const from = nodes.get(edge.from)!;
        const to = nodes.get(edge.to)!;
        const start = edge.points[0]!;
        const end = edge.points[edge.points.length - 1]!;
        // The line starts on the outside of a source port circle, and the arrow
        // tip stops on the outside of a target port circle.
        const nearestPort = (ports: typeof from.ports, p: { x: number; y: number }) =>
          Math.min(...ports.map(port => Math.hypot(port.x - p.x, port.y - p.y) - port.r));
        expect(Math.abs(nearestPort(from.ports, start)), `${edge.from}→${edge.to} start`).toBeLessThan(2);
        expect(Math.abs(nearestPort(to.ports, end)), `${edge.from}→${edge.to} end`).toBeLessThan(3);
        for (const [id, node] of nodes) {
          if (id === edge.from || id === edge.to) continue;
          for (const p of edge.points) expect(inside(p, node.box), `${edge.from}→${edge.to} crosses ${id}`).toBe(false);
        }
      }
      for (const [i, pill] of report.pills.entries()) {
        for (const [id, node] of nodes) expect(overlap(pill, node.box), `label ${i} covers ${id}`).toBe(false);
        for (const other of report.pills.slice(i + 1)) expect(overlap(pill, other), `label ${i} overlaps another label`).toBe(false);
      }
      await page.screenshot({ path: info.outputPath(`${layout}.png`) });
    });
  }

  for (const theme of ["light", "dark"] as const) {
    test(`short edges shrink to fit, collapse to status chips, show full prompt tooltip, and stay consistent during drag (${theme})`, async ({ page }, info) => {
      await page.goto(`${baseUrl}?layout=short&srvOffline=1&theme=${theme}`);
      await expect(page.locator(".teamwork-node")).toHaveCount(14);
      await expect(page.locator(".teamwork-edge-pill")).toHaveCount(7);
      await page.waitForTimeout(300);

      const longPill = page.locator('.teamwork-edge-pill[data-edge-id="edge_long_a_long_b"]');
      const shrunkPill = page.locator('.teamwork-edge-pill[data-edge-id="edge_shrunk_a_shrunk_b"]');
      const runChip = page.locator('.teamwork-edge-pill[data-edge-id="edge_chip_run_a_chip_run_b"]');
      const doneChip = page.locator('.teamwork-edge-pill[data-edge-id="edge_chip_done_a_chip_done_b"]');
      const stopChip = page.locator('.teamwork-edge-pill[data-edge-id="edge_chip_stop_a_chip_stop_b"]');
      const blkChip = page.locator('.teamwork-edge-pill[data-edge-id="edge_chip_blk_a_chip_blk_b"]');
      const offChip = page.locator('.teamwork-edge-pill[data-edge-id="edge_chip_off_a_chip_off_b"]');

      await expect(longPill).toHaveAttribute("data-label-mode", "full");
      await expect(shrunkPill).toHaveAttribute("data-label-mode", "shrunk");
      await expect(shrunkPill).toContainText("1.8s");
      for (const chip of [runChip, doneChip, stopChip, blkChip, offChip]) {
        await expect(chip).toHaveAttribute("data-label-mode", "chip");
      }
      await expect(runChip).toHaveClass(/is-running/);
      await expect(doneChip).toHaveClass(/is-completed/);
      await expect(stopChip).toHaveClass(/is-failed/);
      await expect(blkChip).toHaveClass(/is-blocked_permission/);
      await expect(offChip).toHaveClass(/is-disconnected/);

      // Verify in real rendered pixels: no pill overlaps any card, and each edge
      // keeps at least 16px of visible line (scaled by zoom) next to both ports.
      const geometryCheck = await page.evaluate(() => {
        const world = document.querySelector<HTMLElement>(".teamwork-canvas-world")!;
        const zoomMatch = world.style.transform.match(/scale\(([^)]+)\)/);
        const zoom = zoomMatch ? Number(zoomMatch[1]) : 1;
        const rect = (el: Element) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        };
        const nodes = [...document.querySelectorAll<HTMLElement>(".teamwork-node[data-node-id]")].map(el => ({
          id: el.dataset.nodeId!,
          box: rect(el),
        }));
        const edges = [...document.querySelectorAll<SVGGElement>(".teamwork-edge-group")].map(group => {
          const path = group.querySelector<SVGPathElement>(".teamwork-edge-path")!;
          const m = path.getScreenCTM()!;
          const s = path.getPointAtLength(0);
          const e = path.getPointAtLength(path.getTotalLength());
          return {
            id: `edge_${group.dataset.from}_${group.dataset.to}`,
            startX: m.a * s.x + m.c * s.y + m.e,
            endX: m.a * e.x + m.c * e.y + m.e,
          };
        });
        const pills = [...document.querySelectorAll<HTMLElement>(".teamwork-edge-pill[data-edge-id]")].map(el => ({
          id: el.dataset.edgeId!,
          mode: el.dataset.labelMode!,
          box: rect(el),
        }));
        return { zoom, nodes, edges, pills };
      });

      const overlap = (a: Rect, b: Rect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      const edgeById = new Map(geometryCheck.edges.map(e => [e.id, e]));
      for (const pill of geometryCheck.pills) {
        for (const node of geometryCheck.nodes) {
          expect(overlap(pill.box, node.box), `${pill.id} covers ${node.id}`).toBe(false);
        }
        const edge = edgeById.get(pill.id)!;
        const leftGapWorld = (pill.box.left - edge.startX) / geometryCheck.zoom;
        const rightGapWorld = (edge.endX - pill.box.right) / geometryCheck.zoom;
        expect(leftGapWorld, `${pill.id} left port clearance`).toBeGreaterThanOrEqual(15);
        expect(rightGapWorld, `${pill.id} right port clearance`).toBeGreaterThanOrEqual(15);
      }

      // Hovering a collapsed chip shows the full prompt tooltip; clicking selects it and opens the inspector.
      await blkChip.hover();
      const tooltip = page.getByRole("tooltip");
      await expect(tooltip).toBeVisible();
      await expect(tooltip).toContainText("未开跨主机权限 · 点此开启");
      await expect(tooltip).toContainText("跨主机发送构建产物并执行验收测试");

      await doneChip.click();
      await expect(page.getByRole("region", { name: "连线任务安排" }).locator("textarea")).toHaveValue("核对成片字幕时间轴并导出最终成片");
      // Moving mouse away keeps the selected chip's tooltip visible.
      await page.mouse.move(4, 4);
      await expect(tooltip).toBeVisible();
      await expect(tooltip).toContainText("核对成片字幕时间轴并导出最终成片");
      await expect(tooltip).toContainText("2.4s");
      await page.screenshot({ path: info.outputPath(`short-${theme}.png`) });

      // Drag long_b left toward long_a and verify live shrink -> chip during drag matches after release.
      const card = page.locator('.teamwork-node[data-node-id="long_b"]');
      const header = (await card.locator(".teamwork-node-head").boundingBox())!;
      const startX = header.x + 30;
      const startY = header.y + 8;
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      // Pull ~100px closer (in screen px scaled by zoom): should shrink cleanly during drag.
      await page.mouse.move(startX - Math.round(100 * geometryCheck.zoom), startY, { steps: 6 });
      await expect(longPill).toHaveAttribute("data-label-mode", "shrunk");
      // Pull ~160px closer total: should collapse to chip during drag.
      await page.mouse.move(startX - Math.round(160 * geometryCheck.zoom), startY, { steps: 6 });
      await expect(longPill).toHaveAttribute("data-label-mode", "chip");
      await page.mouse.up();
      // After release, it stays collapsed to chip.
      await expect(longPill).toHaveAttribute("data-label-mode", "chip");
    });
  }

  for (const [lang, expectedStopped, expectedBlocked] of [
    ["en", "Stopped", "Cross-host permission needed · Click to allow"],
    ["ja", "停止済み", "クロスホスト権限が必要・クリックして許可"],
  ] as const) {
    test(`stopped and blocked short-edge chips localize tooltips cleanly (${lang})`, async ({ page }) => {
      await page.goto(`${baseUrl}?layout=short&runStatus=stopped&srvOffline=1&lang=${lang}`);
      const stopChip = page.locator('.teamwork-edge-pill[data-edge-id="edge_chip_stop_a_chip_stop_b"]');
      const blkChip = page.locator('.teamwork-edge-pill[data-edge-id="edge_chip_blk_a_chip_blk_b"]');
      await expect(stopChip).toHaveAttribute("data-label-mode", "chip");
      await expect(stopChip).toHaveClass(/is-stopped/);
      await stopChip.hover();
      const tooltip = page.getByRole("tooltip");
      await expect(tooltip).toBeVisible();
      await expect(tooltip).toContainText(expectedStopped);
      await expect(tooltip).toContainText("已停止的归档校验任务");

      await blkChip.hover();
      await expect(tooltip).toContainText(expectedBlocked);
    });
  }

  test("CJK glyphs fit vertically while long edge prompts still ellipsize at different zoom levels", async ({ page }) => {
    await page.goto(`${baseUrl}?layout=short&srvOffline=1`);
    const world = page.locator(".teamwork-canvas-world");
    const pill = page.locator('.teamwork-edge-pill[data-edge-id="edge_long_a_long_b"]');
    await expect(pill).toHaveAttribute("data-label-mode", "full");
    await page.evaluate(() => document.fonts.ready);
    for (const action of ["", "放大画布", "缩小画布"]) {
      if (action) {
        const before = await world.evaluate(el => el.style.transform);
        await page.getByRole("button", { name: action, exact: true }).click();
        await expect.poll(() => world.evaluate(el => el.style.transform)).not.toBe(before);
      }
      const metrics = await pill.locator("span").evaluate(span => {
        const range = document.createRange();
        range.selectNodeContents(span);
        const text = range.getBoundingClientRect();
        const box = span.getBoundingClientRect();
        return {
          fits: text.top >= box.top && text.bottom <= box.bottom && span.scrollHeight <= span.clientHeight,
          truncated: span.scrollWidth > span.clientWidth && getComputedStyle(span).textOverflow === "ellipsis",
          height: span.parentElement!.offsetHeight,
        };
      });
      expect(metrics).toEqual({ fits: true, truncated: true, height: 24 });
    }
  });

  test("multi-line top-band tooltip flips inside stage, ellipsized full pills show tooltip, no native title, and Escape dismisses focus/hover tooltips", async ({ page }, info) => {
    await page.goto(`${baseUrl}?layout=short_tooltips&lang=en`);
    await expect(page.locator(".teamwork-edge-pill")).toHaveCount(5);
    await page.waitForTimeout(300);

    const stage = page.locator(".teamwork-stage-wrap");
    const topChip = page.locator('.teamwork-edge-pill[data-edge-id="edge_top_a_top_b"]');
    const capsPill = page.locator('.teamwork-edge-pill[data-edge-id="edge_caps_a_caps_b"]');
    const durPill = page.locator('.teamwork-edge-pill[data-edge-id="edge_dur_a_dur_b"]');
    const widePill = page.locator('.teamwork-edge-pill[data-edge-id="edge_wide_a_wide_b"]');
    const plainPill = page.locator('.teamwork-edge-pill[data-edge-id="edge_plain_a_plain_b"]');
    const tooltip = page.getByRole("tooltip");

    // 1. No edge pill carries a duplicate native title attribute.
    for (const pill of [topChip, capsPill, durPill, widePill, plainPill]) {
      await expect(pill).not.toHaveAttribute("title");
    }

    // 2. Multi-line tooltip near the top 76px-145px band flips below and stays within stage bounds.
    await topChip.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText("Cross-host permission needed · Click to allow");
    await expect(tooltip).toContainText("Validate every cross-host build artifact");
    const [stageRect, chipRect, tipRect] = await Promise.all([
      stage.evaluate(el => el.getBoundingClientRect().toJSON()),
      topChip.evaluate(el => el.getBoundingClientRect().toJSON()),
      tooltip.evaluate(el => el.getBoundingClientRect().toJSON()),
    ]);
    const chipRelTop = chipRect.top - stageRect.top;
    expect(chipRelTop).toBeGreaterThanOrEqual(76);
    expect(chipRelTop).toBeLessThanOrEqual(145);
    expect(tipRect.top).toBeGreaterThanOrEqual(stageRect.top);
    expect(tipRect.top).toBeGreaterThanOrEqual(chipRect.bottom);
    expect(tipRect.bottom).toBeLessThanOrEqual(stageRect.bottom);
    expect(tipRect.left).toBeGreaterThanOrEqual(stageRect.left);
    expect(tipRect.right).toBeLessThanOrEqual(stageRect.right);
    await page.screenshot({ path: info.outputPath("short-tooltips-top-band.png") });

    // 3. Pressing Escape dismisses a hover-triggered tooltip without moving the pointer.
    await page.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);

    // 4. Focus-triggered tooltip exposes aria-describedby and dismisses on Escape while keeping focus.
    await topChip.focus();
    await expect(topChip).toBeFocused();
    await expect(tooltip).toBeVisible();
    const tipId = await tooltip.getAttribute("id");
    expect(tipId).toBeTruthy();
    await expect(topChip).toHaveAttribute("aria-describedby", tipId!);
    await page.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);
    await expect(topChip).toBeFocused();
    await expect(topChip).not.toHaveAttribute("aria-describedby");

    // 5. Uppercase English, multi-digit completed duration, and wide-glyph DOM-ellipsized full pills show tooltips.
    await expect(capsPill).toHaveAttribute("data-label-mode", "full");
    await capsPill.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText("UPDATE PRODUCTION CONFIG");

    await expect(durPill).toHaveAttribute("data-label-mode", "full");
    await expect(durPill).toContainText("125.4s");
    await durPill.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText("125.4s");
    await expect(tooltip).toContainText("Sync build artifacts");

    // 16 uppercase W's fit under the 172px heuristic (152px) yet overflow in DOM; real scrollWidth detection catches it.
    await expect(widePill).toHaveAttribute("data-label-mode", "full");
    const wideOverflow = await widePill.locator("span").evaluate(el => el.scrollWidth > el.clientWidth);
    expect(wideOverflow).toBe(true);
    await widePill.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText("WWWWWWWWWWWWWWWW");

    // 6. Genuinely short non-truncated full pill does not pop up a redundant tooltip.
    await expect(plainPill).toHaveAttribute("data-label-mode", "full");
    // Bring the bottom edge above the latest-goal strip before testing a real hover.
    await page.getByRole("button", { name: "Zoom out", exact: true }).click();
    await plainPill.hover();
    await expect(tooltip).toHaveCount(0);

    // 7. Narrow stage (< 280px wide with sidebar open) keeps tooltip clamped inside stage bounds.
    await page.setViewportSize({ width: 500, height: 640 });
    await page.goto(`${baseUrl}?layout=short_tooltips&lang=en`);
    await expect(page.locator(".teamwork-edge-pill")).toHaveCount(5);
    await page.getByRole("button", { name: "Expand left sessions panel", exact: true }).click();
    await page.waitForTimeout(300);
    await topChip.focus();
    await expect(tooltip).toBeVisible();
    const [narrowStageRect, narrowTipRect] = await Promise.all([
      stage.evaluate(el => el.getBoundingClientRect().toJSON()),
      tooltip.evaluate(el => el.getBoundingClientRect().toJSON()),
    ]);
    expect(narrowStageRect.width).toBeLessThan(280);
    expect(narrowTipRect.top).toBeGreaterThanOrEqual(narrowStageRect.top);
    expect(narrowTipRect.left).toBeGreaterThanOrEqual(narrowStageRect.left);
    expect(narrowTipRect.right).toBeLessThanOrEqual(narrowStageRect.right);
    await page.screenshot({ path: info.outputPath("short-tooltips-narrow.png") });
  });
});
