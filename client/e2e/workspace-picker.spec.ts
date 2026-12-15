import { expect, test, type Page } from "@playwright/test";
import type { ViteDevServer } from "vite";
import { createServer } from "./fixtures/vite.js";

let server: ViteDevServer;
test.beforeAll(async () => { server = await createServer({ server: { host: "127.0.0.1", port: 0 } }); await server.listen(); });
test.afterAll(async () => { await server?.close(); });
const open = (page: Page, query = "") => page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/workspace-picker.html" + query);
const finish = (page: Page, folder: string | null) => page.evaluate(value => (window as any).pickerFixture.finish(value), folder);

for (const os of ["macOS", "Windows"]) test(`${os} New Bot uses the system chooser, preserves cancel and shows shared and private warnings`, async ({ page }) => {
  const shared = os === "Windows" ? "D:\\projects\\项目 A" : "/projects/项目 A";
  await open(page, os === "Windows" ? "?windows" : "");
  const browse = page.getByRole("button", { name: "浏览文件夹…" });
  await browse.click();
  await expect(browse).toBeDisabled();
  await finish(page, shared);
  await expect(page.locator(".new-bot-shared-workspace")).toContainText("Reviewer");
  await browse.click();
  await finish(page, null);
  await expect(page.locator(".workspace-chip-hint")).toHaveText(shared);
  await browse.click();
  await finish(page, os === "Windows" ? "D:\\private-bot" : "/private-bot");
  await expect(page.locator(".new-bot-shared-workspace")).toContainText("私有工作区");
  expect(await page.evaluate(() => (window as any).pickerFixture.browses)).toBe(0);
});

test("native workspace selection fills the path, preserves the alias and waits for Add", async ({ page }) => {
  await open(page, "?add");
  const field = page.getByLabel("文件夹路径");
  await field.fill("/draft");
  await page.getByLabel("工作区名称").fill("Writing");
  const browse = page.getByRole("button", { name: "浏览目录" });
  await browse.click();
  await finish(page, null);
  await expect(field).toHaveValue("/draft");
  await browse.click();
  await finish(page, "/projects/项目 A");
  await expect(field).toHaveValue("/projects/项目 A");
  const saves = () => page.evaluate(() => (window as any).pickerFixture.saves);
  expect(await saves()).toEqual([]);
  await page.getByRole("button", { name: "添加", exact: true }).click();
  await expect.poll(saves).toEqual([{ name: "Writing", path: "/projects/项目 A" }]);
});

test("a different Host never receives a late native selection or opens another system picker", async ({ page }) => {
  await open(page, "?add");
  const browse = page.getByRole("button", { name: "浏览目录" });
  await browse.click();
  await expect(browse).toBeDisabled();
  await page.evaluate(() => (window as any).pickerFixture.render("remote"));
  await expect(browse).toBeEnabled();
  await finish(page, "/local-only");
  await browse.click();
  await expect(page.locator(".workspace-browser-path")).toHaveText("/projects");
  await expect(page.getByLabel("文件夹路径")).toHaveValue("");
  expect(await page.evaluate(() => (window as any).pickerFixture.dialogs)).toBe(1);
});

test("only a native failure falls back to the Host browser and the next click can retry", async ({ page }) => {
  await open(page);
  const browse = page.getByRole("button", { name: "浏览文件夹…" });
  await browse.click();
  await page.evaluate(() => (window as any).pickerFixture.fail());
  await expect(page.locator(".workspace-browser-path")).toHaveText("/projects");
  await page.getByRole("button", { name: "收起目录" }).click();
  await browse.click();
  await finish(page, null);
  await expect(browse).toBeEnabled();
  await expect(page.locator(".workspace-browser")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).pickerFixture.dialogs)).toBe(2);
});

test("reconnecting the same Host cannot apply a stale choice to the new session", async ({ page }) => {
  await open(page, "?add");
  const browse = page.getByRole("button", { name: "浏览目录" });
  const field = page.getByLabel("文件夹路径");
  await field.fill("/draft");
  await browse.click();
  await page.evaluate(() => { (window as any).pickerFixture.epoch++; });
  await finish(page, "/stale");
  await expect(browse).toBeEnabled();
  await expect(field).toHaveValue("/draft");
  await browse.click();
  await finish(page, "/fresh");
  await expect(field).toHaveValue("/fresh");
});
