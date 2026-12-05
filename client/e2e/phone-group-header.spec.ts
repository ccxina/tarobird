import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { selectConversation, showDisconnectedBots } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block", viewport: { width: 411, height: 860 }, isMobile: true, hasTouch: true });

async function pair(page: Page, hub: HubServer) {
  await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await showDisconnectedBots(page);
}

/** Every visible control of the mode row sits on one line inside the row, below the header. */
const rowGeometry = (page: Page) => page.evaluate(() => {
  const header = document.querySelector(".conversation-header")!.getBoundingClientRect();
  const strip = document.querySelector(".group-discussion-strip")!;
  const box = strip.getBoundingClientRect();
  const controls = [...strip.children].filter(node => node instanceof HTMLElement && node.offsetParent).map(node => {
    const rect = node.getBoundingClientRect();
    // Content that spills out of its own control would paint over its neighbour.
    return { name: node.className, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, spill: node.scrollWidth - node.clientWidth };
  });
  return { headerBottom: header.bottom, top: box.top, bottom: box.bottom, left: box.left, right: box.right, viewport: innerWidth, controls };
});

function expectOneRow(row: Awaited<ReturnType<typeof rowGeometry>>) {
  expect(row.top).toBeGreaterThanOrEqual(row.headerBottom - 1);
  expect(row.bottom - row.top).toBeLessThanOrEqual(50);
  expect(row.right).toBeLessThanOrEqual(row.viewport + 0.5);
  for (const control of row.controls) {
    expect(control.top, control.name).toBeGreaterThanOrEqual(row.top - 0.5);
    expect(control.bottom, control.name).toBeLessThanOrEqual(row.bottom + 0.5);
    expect(control.left, control.name).toBeGreaterThanOrEqual(row.left - 0.5);
    expect(control.right, control.name).toBeLessThanOrEqual(row.right + 0.5);
    expect(control.spill, control.name).toBeLessThanOrEqual(1);
  }
  for (let i = 1; i < row.controls.length; i++) expect(row.controls[i]!.left, row.controls[i]!.name).toBeGreaterThanOrEqual(row.controls[i - 1]!.right - 0.5);
}

test("phone group keeps the topic chip and group mode in one row under the header", async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "phone-group-header-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','研究助手','fixture'),('beta','测试助手','fixture')");
    const group = await hub.store.createConversation("owner", ["alpha", "beta"], "QA 群组验收", "phone-header-group", { type: "group" });
    await hub.store.createConversation("owner", ["alpha", "beta"], "QA-opus-luna 单测", "phone-header-topic-1", { type: "group", parentId: group.id });
    await hub.store.createConversation("owner", ["alpha", "beta"], "发布顺序", "phone-header-topic-2", { type: "group", parentId: group.id });
    await pair(page, hub); await selectConversation(page, group.title);

    const strip = page.getByRole("region", { name: "群聊方式与讨论状态", exact: true });
    const chip = strip.getByRole("button", { name: "默认讨论 · 2 个话题 · 全部话题", exact: true });
    await expect(chip).toBeVisible();
    // No separate topic strip; the default-replies shortcut lives in 设置群聊方式 on phones.
    await expect(page.locator(".group-topic-navigation, .topic-tabs, .topic-create")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "设置全群默认回复", exact: true })).toHaveCount(0);
    // 事项 is an icon like 成员 and keeps its accessible name.
    const items = page.getByRole("button", { name: "打开全群事项", exact: true });
    await expect(items).toBeVisible();
    await expect(items.getByText("事项", { exact: true })).toBeHidden();

    await page.getByRole("button", { name: "设置群聊方式", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "群组设置", exact: true });
    await settings.getByRole("radio", { name: /^独立评议/ }).check();
    await settings.getByRole("button", { name: "保存", exact: true }).click();
    await expect(settings).toHaveCount(0);
    await expect(strip.getByRole("button", { name: "发起讨论", exact: true })).toBeVisible();
    expectOneRow(await rowGeometry(page));
    await page.screenshot({ path: info.outputPath("phone-group-header.png") });

    // Topics switch through the chip's directory; the chip then names the topic.
    await chip.click();
    const directory = page.getByRole("dialog", { name: "群内话题", exact: true });
    await directory.locator(".topic-directory-row").filter({ hasText: "QA-opus-luna 单测" }).click();
    await expect(page.getByRole("heading", { name: "QA-opus-luna 单测", exact: true })).toBeVisible();
    const topicChip = page.getByRole("button", { name: "QA-opus-luna 单测 · 2 个话题 · 全部话题", exact: true });
    await expect(topicChip).toBeVisible();
    // Narrow phones keep one row: the long topic name gives way first, keeping a
    // few characters; at 320px 发起讨论 drops to its icon but keeps its name.
    for (const width of [360, 320]) {
      await page.setViewportSize({ width, height: 700 });
      await expect(page.getByRole("button", { name: "发起讨论", exact: true })).toBeVisible();
      expectOneRow(await rowGeometry(page));
      const name = await topicChip.locator("span").evaluate((node: HTMLElement) => ({ cut: node.scrollWidth > node.clientWidth, width: node.clientWidth, em: parseFloat(getComputedStyle(node).fontSize) }));
      expect(name.cut).toBe(true);
      expect(name.width).toBeGreaterThanOrEqual(3 * name.em - 0.5);
      await page.screenshot({ path: info.outputPath(`phone-group-header-topic-${width}.png`) });
    }

    // Back to the group discussion and new topics are in the same directory.
    await topicChip.click();
    await expect(directory.getByRole("button", { name: "新建话题", exact: true })).toBeVisible();
    await directory.locator(".topic-default-row").click();
    await expect(page.getByRole("heading", { name: group.title, exact: true })).toBeVisible();
    await expect(chip).toBeVisible();
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});
