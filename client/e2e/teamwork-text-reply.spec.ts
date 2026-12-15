import { expect, test, type Page } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";

test.use({ serviceWorkers: "block" });

// Optional review captures. Unset in CI.
const SHOTS = process.env.TEAMWORK_TEXT_REPLY_SHOTS;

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
  await server?.close();
});

async function open(page: Page, lang: "zh" | "en", viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  await page.goto(`${baseUrl}?inlineQuestions=1&showcase=1&textReply=1&lang=${lang}`);
  const node = page.locator('.teamwork-node[data-node-id="node_publish"]');
  await expect(node).toBeVisible();
  return node;
}

const replies = (page: Page) =>
  page.evaluate(() => (window as unknown as { __teamworkTextReplies?: unknown[] }).__teamworkTextReplies ?? []);

test("a plain-text question waits on the canvas and is answered from the focus card", async ({ page }) => {
  const node = await open(page, "zh", { width: 1320, height: 800 });
  await expect(node.locator(".teamwork-node-status")).toHaveText("等你回复");
  const callout = node.locator(".teamwork-approval-callout");
  await expect(callout).toContainText("Codex 问了你一句");
  await page.mouse.move(5, 5);
  if (SHOTS) await node.screenshot({ path: `${SHOTS}/desktop-node.png`, animations: "disabled" });

  await callout.getByRole("button", { name: "去回复" }).click();
  const card = page.getByTestId("teamwork-focus-card");
  await expect(card.locator(".teamwork-focus-title-desktop")).toHaveText("发布准备 (macmini) 在等你回复");
  await expect(card.locator(".teamwork-focus-text-question")).toContainText("回我一个「发」我就点 Post");
  const submit = card.getByRole("button", { name: "回复并继续" });
  await expect(submit).toBeDisabled();
  await card.getByRole("textbox", { name: "回复 Codex" }).fill("发");
  await expect(submit).toBeEnabled();
  await page.mouse.move(5, 5);
  if (SHOTS) await card.screenshot({ path: `${SHOTS}/desktop-card.png`, animations: "disabled" });

  await submit.click();
  await expect.poll(() => replies(page)).toEqual([{ nodeId: "node_publish", messageId: "msg_text_ask", text: "发" }]);
  await expect(node.locator(".teamwork-node-status")).not.toHaveText("等你回复");
  await expect(page.getByRole("button", { name: "1 个节点在等你" })).toHaveCount(0);
});

test("the minimap leaves the reply action clickable in short desktop windows", async ({ page }) => {
  for (const viewport of [{ width: 1120, height: 590 }, { width: 1190, height: 680 }]) {
    const node = await open(page, "zh", viewport);
    const map = page.locator(".teamwork-minimap");
    await expect(map).toBeVisible();
    await node.getByRole("button", { name: "去回复" }).click({ timeout: 5000 });
    const card = page.getByTestId("teamwork-focus-card");
    await expect(card.getByRole("textbox", { name: "回复 Codex" })).toBeVisible();
    await card.getByRole("button", { name: "不用回，直接继续" }).click();
    await expect(node.locator(".teamwork-approval-callout")).toHaveCount(0);
    await expect(map).toBeVisible();
    await expect(map).toHaveCSS("translate", "none");
  }
});

test("continuing without a reply accepts the current answer", async ({ page }) => {
  const node = await open(page, "zh", { width: 1320, height: 800 });
  await node.getByRole("button", { name: "去回复" }).click();
  await page.getByTestId("teamwork-focus-card").getByRole("button", { name: "不用回，直接继续" }).click();
  await expect.poll(() => replies(page)).toEqual([{ nodeId: "node_publish", messageId: "msg_text_ask" }]);
});

test("the phone bottom sheet keeps the reply and both actions on screen", async ({ page }) => {
  await open(page, "zh", { width: 390, height: 780 });
  await page.getByRole("button", { name: "1 个节点在等你" }).click();
  const card = page.getByTestId("teamwork-focus-card");
  await expect(card.locator(".teamwork-focus-title-mobile")).toHaveText("发布准备 · 等你回复");
  await card.getByRole("textbox", { name: "回复 Codex" }).fill("发");
  const footer = card.locator(".teamwork-focus-footer");
  for (const name of ["不用回，直接继续", "回复并继续"]) {
    const box = await footer.getByRole("button", { name }).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  }
  await page.mouse.move(5, 5);
  if (SHOTS) await card.screenshot({ path: `${SHOTS}/phone-card.png`, animations: "disabled" });
});

test("English copy", async ({ page }) => {
  const node = await open(page, "en", { width: 1320, height: 800 });
  await expect(node.locator(".teamwork-node-status")).toHaveText("Waiting for your reply");
  await node.getByRole("button", { name: "Reply", exact: true }).click();
  const card = page.getByTestId("teamwork-focus-card");
  await expect(card.getByRole("button", { name: "Reply and continue" })).toBeVisible();
  await expect(card.getByRole("button", { name: "Continue without replying" })).toBeVisible();
});

test("a collapsed text draft survives reopening and stopping the workflow", async ({ page }) => {
  const node = await open(page, "zh", { width: 1320, height: 800 });
  await node.getByRole("button", { name: "去回复" }).click();
  const card = page.getByTestId("teamwork-focus-card");
  const text = card.getByRole("textbox", { name: "回复 Codex" });
  await text.fill("draft for the owner");
  await card.getByRole("button", { name: "先收起" }).click();
  await page.getByRole("button", { name: "继续作答" }).click();
  await expect(text).toHaveValue("draft for the owner");
  await card.getByRole("button", { name: "先收起" }).click();
  await page.locator(".teamwork-command-bar").getByRole("button", { name: "停止" }).click();
  await page.getByRole("button", { name: "查看草稿" }).click({ timeout: 5000 });
  await expect(text).toHaveValue("draft for the owner");
  await expect(card.getByRole("button", { name: "回复并继续" })).toBeDisabled();
  await expect(card.getByRole("button", { name: "不用回，直接继续", exact: true })).toBeDisabled();
  expect(await replies(page)).toEqual([]);
});
