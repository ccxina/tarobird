import { expect, type Locator, type Page } from "@playwright/test";

/** Desktop side panel (2026-12-12): one 「侧边栏」 header button opens a panel whose tab row holds 文件, the
 * Workbench pages, the side conversation and a plugin panel; 「新标签页」 shows the start page. */
const header = (page: Page) => page.locator(".conversation-main > .conversation-header").filter({ visible: true });

export const sidePanelToggle = (page: Page) => header(page).getByRole("button", { name: "侧边栏", exact: true });

export async function openSidePanel(page: Page) {
  const toggle = sidePanelToggle(page);
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
}

export async function closeSidePanel(page: Page) {
  const toggle = sidePanelToggle(page);
  if (await toggle.getAttribute("aria-expanded") === "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
}

/** The start page of the open side panel, opening it with 「新标签页」 when a page is showing. */
export async function openStartPage(page: Page): Promise<Locator> {
  await openSidePanel(page);
  const start = page.locator(".side-panel-start").filter({ visible: true });
  if (!await start.count()) await page.getByRole("button", { name: "新标签页", exact: true }).filter({ visible: true }).click();
  await expect(start).toBeVisible();
  return start;
}

/** 新建 → 演示文稿 / 白板 / 笔记 on the start page. */
export async function createFromStartPage(page: Page, name: string) {
  const start = await openStartPage(page);
  await start.getByRole("button", { name, exact: true }).click();
}

/** 新建 · 导入 → one of the import entries (导入 Markdown / 文本, 导入演示文稿 (.pptx), 导入项目, 从主机打开, 共享给我的项目). */
export async function openStartImport(page: Page, name: string) {
  const start = await openStartPage(page);
  await start.getByRole("button", { name: "导入", exact: true }).click();
  await start.getByRole("menu").getByRole("button", { name, exact: true }).click();
}

/** Type a URL into the start page's search box: opens it as a web page. */
export async function openWebPageFromStart(page: Page, url = "https://example.com/") {
  const start = await openStartPage(page);
  const box = start.getByRole("search").getByRole("textbox");
  await box.fill(url); await box.press("Enter");
}

export async function openSideConversation(page: Page) {
  const tab = page.getByRole("tab", { name: "侧边对话", exact: true }).filter({ visible: true });
  if (await tab.count()) { await tab.click(); return; }
  const start = await openStartPage(page);
  await start.getByRole("button", { name: "侧边对话", exact: true }).click();
  await expect(page.getByRole("complementary", { name: "侧边对话", exact: true })).toBeVisible();
}

export async function openFilesTab(page: Page) {
  await openSidePanel(page);
  await page.getByRole("tab", { name: "文件", exact: true }).filter({ visible: true }).click();
}
