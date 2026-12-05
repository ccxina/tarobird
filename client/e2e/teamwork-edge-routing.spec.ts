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

  for (const layout of ["row", "stack", "fan", "ring"]) {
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
});
