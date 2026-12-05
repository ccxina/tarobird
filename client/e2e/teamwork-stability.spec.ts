import { expect, test } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";

test.use({ serviceWorkers: "block", viewport: { width: 1440, height: 900 } });

test.describe("Team work stability", () => {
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

  test("releasing the canvas before queued pan updates render keeps Team work on screen", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(baseUrl);
    const stage = page.getByRole("group", { name: "工作流画布" });
    await expect(stage).toBeVisible();
    const box = (await stage.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + 90;
    const fire = (type: string, clientX: number) =>
      page.evaluate(([type, clientX, clientY]) => {
        document.querySelector(".teamwork-stage-wrap")!.dispatchEvent(
          new PointerEvent(type as string, { bubbles: true, clientX: clientX as number, clientY: clientY as number, button: 0, buttons: 1, pointerId: 1, isPrimary: true }),
        );
      }, [type, clientX, y] as const);
    await fire("pointerdown", x);
    await expect(stage).toHaveClass(/is-panning/);
    // Two moves queue viewport updates; the release arrives before React renders them.
    await page.evaluate(([x, y]) => {
      const stage = document.querySelector(".teamwork-stage-wrap")!;
      const send = (type: string, clientX: number) =>
        stage.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, clientY: y, button: 0, buttons: type === "pointerup" ? 0 : 1, pointerId: 1, isPrimary: true }));
      send("pointermove", x + 30);
      send("pointermove", x + 60);
      send("pointerup", x + 60);
    }, [x, y] as const);
    await page.waitForTimeout(300);
    expect(errors).toEqual([]);
    await expect(page.getByRole("region", { name: "Team work" })).toBeVisible();
    await expect(stage).not.toHaveClass(/is-panning/);
  });

  test("a Team work render failure shows a way back instead of a blank window", async ({ page }) => {
    await page.goto(baseUrl);
    const canvas = page.getByRole("group", { name: "工作流画布" });
    await expect(canvas).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event("teamwork-crash-fixture")));
    const failure = page.getByRole("alert").filter({ hasText: "画布遇到错误" });
    await expect(failure).toBeVisible();
    await expect(page.getByRole("heading", { name: "Team work 出错了" })).toBeVisible();
    await expect(page.getByRole("button", { name: "重新加载应用" })).toBeVisible();
    // Retry mounts Team work again.
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await expect(canvas).toBeVisible();
    await expect(failure).toHaveCount(0);
    // Back to chat leaves Team work.
    await page.evaluate(() => window.dispatchEvent(new Event("teamwork-crash-fixture")));
    await page.getByRole("button", { name: "返回聊天", exact: true }).click();
    await expect(page.getByTestId("closed-state")).toBeVisible();
  });

  test("when a retry fails again, reloading the app is the way forward", async ({ page }) => {
    await page.goto(baseUrl);
    await expect(page.getByRole("group", { name: "工作流画布" })).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event("teamwork-crash-fixture-always")));
    await page.getByRole("button", { name: "重试", exact: true }).click();
    // The remount failed the same way: no second retry, reload is the main action.
    await expect(page.getByText("重试无法恢复，请重新加载应用。")).toBeVisible();
    await expect(page.getByRole("button", { name: "重试", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "重新加载应用" })).toHaveClass(/primary/);
    await page.getByRole("button", { name: "返回聊天", exact: true }).click();
    await expect(page.getByTestId("closed-state")).toBeVisible();
  });

  test("Team work code that fails to load offers a reload, not a retry", async ({ page }) => {
    await page.goto(`${baseUrl}?importFailure=1`);
    await expect(page.getByRole("heading", { name: "Team work 出错了" })).toBeVisible();
    await expect(page.getByText("重试无法恢复，请重新加载应用。")).toBeVisible();
    await expect(page.getByRole("button", { name: "重试", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "重新加载应用" })).toHaveClass(/primary/);
    await expect(page.getByRole("button", { name: "返回聊天", exact: true })).toBeVisible();
  });
});
