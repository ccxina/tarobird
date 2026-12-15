import { expect, test, type Page } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";

// Issue #814: Devices & network ▸ this computer's Host ▸ 运行 stops the
// App-managed local Host after an in-App confirmation; Settings ▸ General
// chooses what Quit does with it.
const html = '<!doctype html><html><body><div id="root"></div><script type="module" src="/e2e/fixtures/local-host-stop.tsx"></script></body></html>';
async function open(page: Page, search: string, run: () => Promise<void>) {
  const vite = await createServer({ optimizeDeps: { entries: ["e2e/fixtures/local-host-stop.tsx"] }, plugins: [{ name: "local-host-stop-fixture", configureServer(server) { server.middlewares.use(async (request, response, next) => { if (!request.url?.startsWith("/__local-host-stop")) return next(); response.setHeader("Content-Type", "text/html"); response.end(await server.transformIndexHtml("/__local-host-stop", html)); }); } }], server: { host: "127.0.0.1", port: 0, hmr: false } });
  await vite.listen();
  try {
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`${vite.resolvedUrls!.local[0]}__local-host-stop${search}`);
    await run();
  } finally { await vite.close(); }
}
// Page slides animate; capture only settled frames.
const settled = async (page: Page) => { await page.mouse.move(0, 0); await expect.poll(() => page.evaluate(() => document.getAnimations().filter(animation => animation.playState === "running").length)).toBe(0); };
const fixture = (page: Page) => page.evaluate(() => { const value = (window as any).stopFixture; return { inspects: value.inspects, stops: value.stops, starts: value.starts, quitChoices: [...value.quitChoices] }; });

test("this computer's running Host shows its working Bots and stops only after confirming", async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 860 });
  await open(page, "", async () => {
    const run = page.getByRole("region", { name: "运行" });
    await expect(run.getByText("本机主机", { exact: true })).toBeVisible();
    await expect(run.getByText("运行中 · 2 个 Bot 正在工作")).toBeVisible();
    await expect(run.getByText("停止后这台电脑上的 Bot 不再工作，手机也连不上它；随时可以在这里重新启动。")).toBeVisible();
    await settled(page);
    await page.screenshot({ path: test.info().outputPath("network-run-running.png") });

    // Back keeps everything running.
    await run.getByRole("button", { name: "停止本机主机" }).click();
    let dialog = page.getByRole("dialog", { name: "停止本机主机？" });
    await expect(dialog.getByText("2 个 Bot 正在工作，停止会中断这些任务。")).toBeVisible();
    await expect(dialog.getByText("本机主机会保持停止，App 不会自动重新启用；需要时在「设备与网络」点「启动本机主机」。")).toBeVisible();
    await settled(page);
    await page.screenshot({ path: test.info().outputPath("network-run-confirm.png") });
    await dialog.getByRole("button", { name: "返回" }).last().click();
    await expect(dialog).toHaveCount(0);
    expect((await fixture(page)).stops).toBe(0);

    await run.getByRole("button", { name: "停止本机主机" }).click();
    dialog = page.getByRole("dialog", { name: "停止本机主机？" });
    await dialog.getByRole("button", { name: "停止本机主机" }).click();
    await expect(dialog.getByRole("button", { name: "正在停止本机主机…" })).toBeDisabled();
    await page.evaluate(() => (window as any).stopFixture.release());
    await expect(dialog).toHaveCount(0);
    // The existing stopped state and its start entry take over the same place.
    await expect(run.getByText("已停止", { exact: true })).toBeVisible();
    await expect(run.getByRole("button", { name: "启动本机主机" })).toBeVisible();
    await expect(run.getByRole("button", { name: "停止本机主机" })).toHaveCount(0);
    await settled(page);
    await page.screenshot({ path: test.info().outputPath("network-run-stopped.png") });
    await run.getByRole("button", { name: "启动本机主机" }).click();
    expect(await fixture(page)).toMatchObject({ stops: 1, starts: 1 });
  });
});

test("a failed stop stays in the confirmation with the reason, and nothing is counted when unknown", async ({ page }) => {
  await open(page, "?failStop&working=-1", async () => {
    const run = page.getByRole("region", { name: "运行" });
    await expect(run.getByText("运行中", { exact: true })).toBeVisible();
    await run.getByRole("button", { name: "停止本机主机" }).click();
    const dialog = page.getByRole("dialog", { name: "停止本机主机？" });
    await expect(dialog.getByText("正在进行的任务会被中断。")).toBeVisible();
    await dialog.getByRole("button", { name: "停止本机主机" }).click();
    await page.evaluate(() => (window as any).stopFixture.release());
    await expect(dialog.getByRole("alert")).toContainText("tarobot stop");
    await expect(dialog.getByRole("button", { name: "停止本机主机" })).toBeEnabled();
    await dialog.getByRole("button", { name: "返回" }).last().click();
    await expect(run.getByRole("alert")).toContainText("未能停止本机主机");
    await expect(run.getByRole("button", { name: "停止本机主机" })).toBeVisible();
  });
});

test("Settings ▸ General chooses what Quit does with this computer's Host", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 520 });
  await open(page, "?view=settings", async () => {
    const select = page.getByLabel("退出 TaroBird 时");
    await expect(select).toHaveValue("ask");
    await expect(select.locator("option")).toHaveText(["每次询问", "只退出 App", "同时停止本机主机"]);
    await settled(page);
    await page.screenshot({ path: test.info().outputPath("settings-quit-host.png") });
    await select.selectOption("stop");
    await expect.poll(async () => (await fixture(page)).quitChoices).toEqual(["stop"]);
    await select.selectOption("ask");
    await expect.poll(async () => (await fixture(page)).quitChoices).toEqual(["stop", "ask"]);
  });
  await open(page, "?view=settings&choice=app&failSet", async () => {
    const select = page.getByLabel("退出 TaroBird 时");
    await expect(select).toHaveValue("app");
    await select.selectOption("stop");
    await expect(page.getByRole("alert")).toHaveText("设置失败");
    await expect(select).toHaveValue("app");
  });
});
