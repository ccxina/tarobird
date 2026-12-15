import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";

test.use({ serviceWorkers: "block" });

async function pair(page: Page, hub: HubServer, name: string) {
  await hub.profile.update({ name, revision: (await hub.profile.read()).revision });
  await page.getByLabel("主机名称", { exact: true }).fill(name); await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
}
// Electron trafficLightPosition 18,17 draws three 14px buttons from x 18 to 77, y 17 to 30.
const controls = [[19, 18], [25, 24], [48, 24], [71, 24], [77, 30]] as const;
const underControls = (page: Page) => page.evaluate(points => points.map(([x, y]) => document.elementFromPoint(x, y)?.closest("button,a,input,select,textarea,[role=button],[role=tab]")?.outerHTML.slice(0, 80) ?? null), controls);

async function checkChatHeaderAlignment(page: Page) {
  const shell = page.locator(".host-workspace:not([hidden]) > .app-shell");
  const brand = shell.locator(":scope > .sidebar > .brand");
  const header = shell.locator(":scope > .conversation-main > .conversation-header");
  await expect(brand).toHaveCSS("height", "48px");
  await expect(header).toHaveCSS("height", "48px");
  const box = async (locator: Locator) => {
    await expect(locator).toBeVisible();
    return (await locator.boundingBox())!;
  };
  const title = await box(brand.locator(".wordmark-text"));
  const toggle = await box(brand.locator(".sidebar-toggle"));
  const glyph = await box(brand.locator(".sidebar-toggle > svg"));
  const team = await box(brand.locator(".agent-bus-entry"));
  const create = await box(brand.locator(".sidebar-create-trigger"));
  const avatar = await box(header.locator(".chat-identity > .profile-avatar"));
  const tools = await box(header.locator(".side-panel-trigger"));
  const mid = (rect: { y: number; height: number }) => rect.y + rect.height / 2;
  for (const item of [title, toggle, team, create, tools]) {
    expect(Math.abs(mid(item) - mid(avatar))).toBeLessThanOrEqual(1);
  }
  expect(toggle.x).toBeGreaterThanOrEqual(title.x + title.width - 0.5);
  expect(toggle.x - title.x - title.width).toBeLessThanOrEqual(4);
  // Leave breathing room after the wordmark. Only the ink moves down,
  // keeping the hit target on the same centre line as the other buttons.
  const gap = glyph.x - title.x - title.width;
  expect(gap).toBeGreaterThanOrEqual(9);
  expect(gap).toBeLessThanOrEqual(10.5);
  expect(mid(glyph) - mid(toggle)).toBeCloseTo(1);
  expect(toggle.height).toBe(32);
  expect(toggle.width).toBeGreaterThanOrEqual(26);
  expect(team.x).toBeGreaterThanOrEqual(toggle.x + toggle.width - 0.5);
  expect(create.x).toBeGreaterThanOrEqual(team.x + team.width - 0.5);
  const row = await box(brand);
  expect(Math.abs(row.x + row.width - create.x - create.width)).toBeLessThanOrEqual(1);
}

test("host notices above the title bar exclude only their own rectangle from native dragging", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Electron's app-region property belongs to Chromium");
  await page.setContent(`<html data-desktop-engine="electron"><body style="margin:0">
    <header data-tauri-drag-region="deep" style="height:80px">Chat title</header>
    <div class="host-error" role="alert">Waiting for local tasks<button>Close</button></div>
  </body></html>`);
  for (const file of ["hosts.css", "desktop-window-chrome.css"]) {
    await page.addStyleTag({ content: await readFile(path.resolve("src", file), "utf8") });
  }
  const notice = page.getByRole("alert"), header = page.locator("body>header");
  const region = (node: Element) => getComputedStyle(node).getPropertyValue("app-region");
  const close = page.getByRole("button", { name: "Close", exact: true });
  const buttonBox = (await close.boundingBox())!, headerBox = (await header.boundingBox())!;
  expect(buttonBox.y + buttonBox.height / 2).toBeLessThan(headerBox.y + headerBox.height);
  // DOM stacking alone cannot override Electron's underlying native drag hit
  // region. The fixed notice needs a bounded no-drag rectangle of its own.
  expect(await notice.evaluate(region)).toBe("no-drag");
  expect(await header.evaluate(region)).toBe("drag");
  await page.evaluate(() => { const dialog = document.createElement("dialog"); dialog.className = "lightbox"; dialog.innerHTML = '<header data-tauri-drag-region="deep">Image</header>'; document.body.append(dialog); dialog.showModal(); });
  expect(await notice.evaluate(region)).toBe("none");
  expect(await page.locator("dialog>header").evaluate(region)).toBe("drag");
  await page.locator("dialog").evaluate((node: HTMLDialogElement) => node.close());
  expect(await notice.evaluate(region)).toBe("no-drag");
  await page.evaluate(() => { delete document.documentElement.dataset.desktopEngine; });
  expect(await notice.evaluate(region)).toBe("none");
  await page.evaluate(() => { document.documentElement.dataset.desktopEngine = "electron"; });
  await notice.evaluate(node => node.querySelector("button")!.addEventListener("click", () => node.remove()));
  await close.click(); await expect(notice).toHaveCount(0);
  expect(await header.evaluate(region)).toBe("drag");
  expect(await page.locator("body").evaluate(region)).toBe("none");
});

test("Electron scroll content cannot subtract the title bar's native drag region", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Electron's app-region property belongs to Chromium");
  await page.setContent(`<html data-desktop-engine="electron"><body style="margin:0">
    <header data-tauri-drag-region="deep" style="height:64px;display:flex;align-items:center">
      <span style="flex:1">Title</span><button id="action">Action</button>
      <div class="desktop-menu" data-tauri-drag-region="false"><span id="menu-heading">Menu</span><button>Item</button></div>
    </header>
    <div id="history" style="height:200px;overflow:auto"><div style="height:1000px;padding-top:200px">
      <button id="history-action" style="height:64px;width:100%;display:block">History action</button>
      <div role="group"><span id="history-status">Message status</span></div>
    </div></div>
    <textarea aria-label="Draft">Draft retained</textarea>
    <section class="pairing-page" data-tauri-drag-region=""><h1>Pairing</h1><label>Address<input></label></section>
    <section role="dialog" class="image-preview-lightbox"><header class="image-preview-toolbar"><div class="image-preview-actions" data-tauri-drag-region="deep"><span>Image title</span><button>Close image</button></div></header><p>Image content</p></section>
  </body></html>`);
  await page.addStyleTag({ content: await readFile(path.resolve("src/desktop-window-chrome.css"), "utf8") });
  const region = (selector: string) => page.locator(selector).evaluate(node => getComputedStyle(node).getPropertyValue("app-region"));
  await page.locator("#history").evaluate(node => { node.scrollTop = 264; });
  // The hidden history control's *unclipped* bounds overlap the title bar.
  // Electron 44+ includes explicit no-drag regions even there. An ordinary
  // content element must instead contribute no native region at all.
  expect(await page.locator("#history-action").evaluate(node => node.getBoundingClientRect().top)).toBe(0);
  expect(await page.evaluate(() => !!document.elementFromPoint(300, 24)?.closest("header"))).toBe(true);
  expect(await region("#history-action")).toBe("none");
  expect(await region("#history-status")).toBe("none");
  expect(await region("textarea")).toBe("none");
  expect(await region("body>header")).toBe("drag");
  expect(await region("#action")).toBe("no-drag");
  expect(await region("#menu-heading")).toBe("no-drag");
  expect(await region(".pairing-page")).toBe("drag");
  expect(await region(".pairing-page h1")).toBe("no-drag");
  expect(await region(".pairing-page input")).toBe("no-drag");
  expect(await region(".image-preview-actions")).toBe("drag");
  expect(await region(".image-preview-actions button")).toBe("no-drag");
  expect(await region(".image-preview-lightbox>p")).toBe("none");
  await page.getByLabel("Draft").fill("Editing still works");
  await expect(page.getByLabel("Draft")).toHaveValue("Editing still works");
  await page.evaluate(() => {
    for (const cls of ["preferences-dialog", "creation-dialog"]) {
      const dialog = document.createElement("dialog"); dialog.className = cls;
      dialog.innerHTML = "<header>Small settings dialog</header>"; document.body.append(dialog); dialog.showModal();
    }
  });
  expect(await region("body>header")).toBe("none");
  expect(await region("dialog.preferences-dialog>header")).toBe("none");
  await page.locator("dialog.creation-dialog").evaluate((node: HTMLDialogElement) => node.close());
  expect(await region("body>header")).toBe("none");
  await page.locator("dialog.preferences-dialog").evaluate((node: HTMLDialogElement) => node.close());
  expect(await region("body>header")).toBe("drag");
  // This checks renderer regions, not OS window movement; native hit testing
  // and CUA acceptance are documented separately.
});

test("any modal over the title bar suspends shell handles but keeps its own window handles", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Electron's app-region property belongs to Chromium");
  // A report's close button sits at y≈28–60, over the 56px conversation header.
  await page.setContent(`<html data-desktop-engine="electron"><body style="margin:0">
    <header class="conversation-header" data-tauri-drag-region="deep" style="height:56px"><span>Chat</span><button id="header-action">Action</button></header>
    <dialog class="report-panel"><header><strong>Report</strong><button id="report-close">Close</button></header></dialog>
    <dialog class="widget-panel widget-expanded"><header><button id="widget-close">Close</button></header></dialog>
    <dialog class="lightbox image-preview-lightbox"><header class="image-preview-toolbar"><div class="image-preview-actions" data-tauri-drag-region="deep"><span>Image</span><button id="image-close">Close</button></div></header></dialog>
    <dialog class="lightbox file-preview-lightbox"><section class="file-preview"><header data-tauri-drag-region="deep"><span>Document</span><button id="file-close">Close</button></header><p>Preview</p></section></dialog>
    <dialog class="creation-dialog"><header>Rename</header></dialog>
  </body></html>`);
  await page.addStyleTag({ content: await readFile(path.resolve("src/desktop-window-chrome.css"), "utf8") });
  const region = (selector: string) => page.locator(selector).evaluate(node => getComputedStyle(node).getPropertyValue("app-region"));
  const modal = (selector: string, open: boolean) => page.locator(selector).evaluate((node: HTMLDialogElement, open) => open ? node.showModal() : node.close(), open);
  expect(await region("body>header")).toBe("drag");
  for (const selector of ["dialog.report-panel", "dialog.widget-panel"]) {
    await modal(selector, true);
    expect(await region("body>header"), selector).toBe("none");
    await modal(selector, false);
  }
  await modal("dialog.image-preview-lightbox", true);
  expect(await region("body>header")).toBe("none");
  expect(await region(".image-preview-actions")).toBe("drag");
  expect(await region("#image-close")).toBe("no-drag");
  // A small dialog opened above the lightbox: the lower toolbar handle must not cover it.
  await modal("dialog.creation-dialog", true);
  expect(await region(".image-preview-actions")).toBe("none");
  expect(await region("body>header")).toBe("none");
  await modal("dialog.creation-dialog", false);
  expect(await region(".image-preview-actions")).toBe("drag");
  await modal("dialog.image-preview-lightbox", false);
  // A document preview keeps its own header as the window handle.
  await modal("dialog.file-preview-lightbox", true);
  expect(await region("body>header")).toBe("none");
  expect(await region(".file-preview>header")).toBe("drag");
  expect(await region("#file-close")).toBe("no-drag");
  expect(await region(".file-preview>p")).toBe("none");
  await modal("dialog.file-preview-lightbox", false);
  expect(await region("body>header")).toBe("drag");
  expect(await region("#header-action")).toBe("no-drag");
});

test("the macOS overlay title bar keeps the traffic lights clear in every desktop layout, and the web stays unchanged", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "window-chrome-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  try {
    for (const [hub, id] of [[a, "alpha"], [b, "beta"]] as const) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES(?,?,?,1)", [id, `${id} 助手`, "fixture"]);
      const chat = await hub.store.createConversation("owner", [id], `${id} 对话`, `${id}-chat`);
      await hub.store.publishBotMessage(id, { conversationId: chat.id, status: "complete", blocks: [{ type: "text", text: "已经整理好了。" }] });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(a.url); await pair(page, a, "macmini"); await clickAppAction(page, "连接另一台主机"); await pair(page, b, "MacBook");
    const shell = page.locator(".host-workspace:not([hidden]) .app-shell");
    const brand = shell.locator(":scope>.sidebar>.brand");
    await expect(page.getByLabel("筛选运行主机").filter({ visible: true }).first()).toBeVisible();
    await shell.locator(".sidebar [data-conversation-id]").first().click();
    // A browser keeps the normal brand row.
    await expect.poll(() => brand.evaluate(node => getComputedStyle(node).paddingLeft)).toBe("6px");
    await page.evaluate(() => { document.documentElement.dataset.windowChrome = "mac-overlay"; });
    // Wide: the lights sit in the brand row; the host filter and search start below it.
    expect(await underControls(page)).toEqual([null, null, null, null, null]);
    expect(await brand.locator(":scope>*").first().evaluate(node => node.getBoundingClientRect().left)).toBeGreaterThanOrEqual(88);
    await checkChatHeaderAlignment(page);
    const rowBottom = await brand.evaluate(node => node.getBoundingClientRect().bottom);
    expect(await page.locator(".host-controls").filter({ visible: true }).first().evaluate(node => node.getBoundingClientRect().top)).toBeGreaterThanOrEqual(rowBottom);
    const productName = brand.locator(".wordmark-text");
    await expect(productName).toBeVisible();
    expect(await productName.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    // Team work covers the window; its top bar starts after the lights too.
    await brand.getByRole("button", { name: "打开 Team work", exact: true }).click();
    const back = page.getByRole("region", { name: "Team work" }).getByRole("button", { name: "返回聊天", exact: true });
    await expect(back).toBeVisible();
    expect(await underControls(page)).toEqual([null, null, null, null, null]);
    expect(await back.evaluate(node => node.getBoundingClientRect().left)).toBeGreaterThanOrEqual(88);
    // In Electron the strip beside the lights moves the window like the bar; a modal suspends it.
    const strip = () => page.locator(".teamwork-shell").evaluate(node => getComputedStyle(node, "::before").getPropertyValue("app-region"));
    expect(await strip()).toBe("none");
    await page.evaluate(() => { document.documentElement.dataset.desktopEngine = "electron"; });
    expect(await strip()).toBe("drag");
    await page.evaluate(() => { const dialog = document.createElement("dialog"); dialog.id = "strip-modal"; document.body.append(dialog); dialog.showModal(); });
    expect(await strip()).toBe("none");
    await page.evaluate(() => { const dialog = document.getElementById("strip-modal") as HTMLDialogElement; dialog.close(); dialog.remove(); delete document.documentElement.dataset.desktopEngine; });
    // A narrow window scrolls the bar sideways; nothing scrolls under the lights.
    await page.setViewportSize({ width: 900, height: 760 });
    const bar = page.locator(".teamwork-topbar");
    expect(await bar.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
    await bar.evaluate(node => { node.scrollLeft = node.scrollWidth; });
    expect(await bar.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
    expect(await underControls(page)).toEqual([null, null, null, null, null]);
    expect(await bar.evaluate(node => node.getBoundingClientRect().left)).toBeGreaterThanOrEqual(88);
    await bar.evaluate(node => { node.scrollLeft = 0; });
    await page.setViewportSize({ width: 1440, height: 900 });
    await back.click(); await expect(back).toHaveCount(0);
    // A menu lives inside the draggable brand row. Its padding and section
    // headings must opt out too; native Tauri already excludes item buttons.
    await brand.getByRole("button", { name: "新建", exact: true }).click();
    const menu = brand.getByRole("group", { name: "新建", exact: true });
    await expect(menu).toHaveAttribute("data-tauri-drag-region", "false");
    await expect(menu.getByRole("button").first()).toBeFocused();
    await page.keyboard.press("Escape"); await expect(menu).toHaveCount(0);
    await expect(brand.getByRole("button", { name: "新建", exact: true })).toBeFocused();
    // At minimum width the native lights and all three controls take priority.
    const separator = shell.getByRole("separator", { name: "调整侧栏宽度", exact: true });
    await separator.focus(); await page.keyboard.press("Home");
    await expect(separator).toHaveAttribute("aria-valuenow", "200");
    await expect(productName).toBeHidden();
    const team = brand.getByRole("button", { name: "打开 Team work", exact: true });
    expect(await team.evaluate(el => el.getBoundingClientRect().left)).toBeGreaterThanOrEqual(88);
    await expect(team.locator(".teamwork-entry-label")).toBeVisible();
    const collapse = brand.getByRole("button", { name: "收起侧栏", exact: true });
    const toggle = await collapse.boundingBox();
    expect(toggle!.x).toBeGreaterThanOrEqual(88);
    expect(toggle!.x + toggle!.width).toBeLessThanOrEqual((await team.boundingBox())!.x + 0.5);
    const right = await brand.locator(".sidebar-create-trigger").evaluate(el => el.getBoundingClientRect().right);
    expect(right).toBeLessThanOrEqual(await separator.evaluate(el => el.getBoundingClientRect().left));
    await collapse.click();
    await expect(brand).toBeHidden();
    expect(await underControls(page)).toEqual([null, null, null, null, null]);
    await shell.getByRole("button", { name: "展开侧栏", exact: true }).click();
    await expect(brand).toBeVisible();
    await separator.dblclick();
    // Mid-width with details open hides the sidebar; the header takes the corner.
    await page.setViewportSize({ width: 1000, height: 760 });
    await shell.getByRole("button", { name: "查看对话详情", exact: true }).click();
    await expect(shell.locator(":scope>.conversation-details")).toBeVisible();
    await expect(shell.locator(":scope>.sidebar")).toBeHidden();
    expect(await underControls(page)).toEqual([null, null, null, null, null]);
    // Narrow: the phone layout keeps a strip above its headers.
    await page.setViewportSize({ width: 700, height: 760 });
    await expect.poll(() => underControls(page)).toEqual([null, null, null, null, null]);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--app-safe-top").trim())).toBe("40px");
    // Full screen hides the lights, so nothing is reserved.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => { document.documentElement.toggleAttribute("data-window-fullscreen", true); });
    await expect.poll(() => brand.evaluate(node => getComputedStyle(node).paddingLeft)).toBe("6px");
  } finally { await a.close(); await b.close(); await rm(root, { recursive: true, force: true }); }
});

test("only the visible Mac image title row receives pointer input; fullscreen and web preserve image gestures", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "window-chrome-image-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('photo','图片助手','fixture',1)");
    const chat = await hub.store.createConversation("owner", ["photo"], "图片窗口", "window-image");
    const bytes = Buffer.from(await page.evaluate(() => { const c = document.createElement("canvas"); c.width = 160; c.height = 160; return c.toDataURL("image/png").split(",")[1]!; }), "base64");
    const attachmentId = await hub.attachments.importForBot("photo", { conversationId: chat.id, name: "window.png", mime: "image/png", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }, bytes);
    await hub.store.publishBotMessage("photo", { conversationId: chat.id, blocks: [{ type: "image", attachmentId, title: "窗口预览" }] });
    await page.goto(hub.url); await pair(page, hub, "验收主机");
    await page.getByRole("button", { name: "窗口预览", exact: true }).click();
    const viewer = page.getByRole("dialog", { name: "图片预览", exact: true });
    const title = viewer.locator(".image-preview-title"), row = viewer.locator(".image-preview-actions");
    const hitsRow = () => title.evaluate(node => { const r = node.getBoundingClientRect(); return !!document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest(".image-preview-actions"); });
    await expect.poll(hitsRow).toBe(false);
    await page.evaluate(() => { document.documentElement.dataset.windowChrome = "mac-overlay"; });
    await expect.poll(hitsRow).toBe(true);
    await expect(row).toHaveCSS("pointer-events", "auto");
    await page.keyboard.press("h"); await expect(viewer).toHaveAttribute("data-controls", "hidden");
    await expect.poll(hitsRow).toBe(false);
    await page.keyboard.press("h"); await expect.poll(hitsRow).toBe(true);
    await page.evaluate(() => { document.documentElement.toggleAttribute("data-window-fullscreen", true); });
    await expect.poll(hitsRow).toBe(false);
    await page.evaluate(() => { document.documentElement.removeAttribute("data-window-fullscreen"); });
    await expect.poll(hitsRow).toBe(true);
    // Controls still receive clicks instead of inheriting a drag surface.
    await viewer.getByRole("button", { name: "关闭", exact: true }).click(); await expect(viewer).toHaveCount(0);
  } finally { await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test("the Windows overlay reserves the right edge for native buttons as the visible pane changes", async ({ browser }) => {
  const fixture = await import("./fixtures/workspace-rail.js");
  const hub = await fixture.makeHub("zh");
  const { page, context } = await fixture.newPage(browser, "zh", { width: 1240, height: 780 });
  try {
    await fixture.pair(page, hub, "zh");
    await fixture.openConv(page, hub.mainTitle);
    const click = (name: string) => page.getByRole("button", { name, exact: true }).filter({ visible: true }).first().click();
    await page.evaluate(() => {
      document.documentElement.dataset.desktopEngine = "electron";
      document.documentElement.dataset.windowChrome = "windows-overlay";
    });
    // Chromium without a native overlay uses the fallback 144px button width.
    const covered = () => page.evaluate(() => {
      const top = innerWidth <= 760 ? 32 : 48;
      const hits = new Set<string>();
      for (let y = 3; y < top; y += 6) for (let x = innerWidth - 142; x < innerWidth; x += 6) {
        const button = document.elementFromPoint(x, y)?.closest("button, input, select, a, [role=button]");
        if (button) hits.add(button.getAttribute("aria-label") || button.className || button.textContent || "unknown");
      }
      return [...hits];
    });
    const clear = () => expect.poll(covered, { timeout: 4000 }).toEqual([]);
    const header = page.locator(".conversation-main>.conversation-header:visible").first();
    await expect(header).toHaveCSS("padding-right", "160px");
    await checkChatHeaderAlignment(page);
    await clear();
    await click("会话工作区");
    await expect(page.locator(".workspace-rail-header:visible")).toBeVisible();
    await expect(header).toHaveCSS("padding-right", "16px");
    await clear();
    await click("刷新工作区");
    await click("会话工作区");
    await expect(page.locator(".workspace-rail-header:visible")).toHaveCount(0);
    await click("侧边栏");
    const sidePanel = page.getByRole("complementary", { name: "工作台", exact: true });
    const toolbar = sidePanel.locator(".workbench-tabrow");
    const actions = toolbar.locator(".workbench-tab-actions");
    const expectToolbarLayout = async (twoRows: boolean, tabrow = toolbar) => {
      await expect.poll(() => tabrow.evaluate((row, twoRows) => {
        const bounds = row.getBoundingClientRect();
        const group = row.querySelector(".workbench-tab-actions")!.getBoundingClientRect();
        const tabs = row.querySelector(".workbench-tab-strip")!.getBoundingClientRect();
        const buttons = [...row.querySelectorAll(".workbench-tab-actions > button")];
        const rowEnd = bounds.top >= 48 ? bounds.right : Math.min(bounds.right, innerWidth - 144);
        const contentEnd = twoRows ? Math.max(...buttons.map(button => button.getBoundingClientRect().right)) : tabs.right;
        const hit = document.elementFromPoint((contentEnd + rowEnd) / 2, group.top + group.height / 2);
        return {
          actionsAtLeft: Math.abs(group.left - bounds.left) < 1
            && Math.abs(buttons[0]!.getBoundingClientRect().left - bounds.left - 4) < 1,
          tabPlacement: twoRows ? tabs.top >= group.bottom && Math.abs(tabs.left - bounds.left) < 1
            : tabs.left >= group.right && Math.abs(tabs.top - group.top) < 1,
          buttonsReachable: buttons.every(button => {
            const rect = button.getBoundingClientRect();
            return rect.right <= rowEnd && Math.abs(rect.top + rect.height / 2 - (group.top + group.height / 2)) < 1
              && button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
          }),
          blankGap: rowEnd - contentEnd >= (twoRows ? 5 : 15) && !!hit && row.contains(hit) && !hit.closest("button, [role=tablist]"),
        };
      }, twoRows)).toEqual({ actionsAtLeft: true, tabPlacement: true, buttonsReachable: true, blankGap: true });
    };
    const expectPopoverInPanel = async (popover: Locator) => {
      await expect(popover).toBeVisible();
      await expect.poll(() => popover.evaluate(node => {
        const row = node.closest(".workbench-tabrow")!.getBoundingClientRect();
        const panel = node.closest(".workbench")!.getBoundingClientRect();
        const box = node.getBoundingClientRect();
        return box.left >= panel.left && box.right <= panel.right && box.top >= row.bottom
          && box.bottom <= panel.bottom && node.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
      })).toBe(true);
    };
    const checkDisclosures = async () => {
      const allTabs = actions.getByRole("button", { name: "全部标签和已关闭内容", exact: true });
      const menu = actions.getByRole("menu");
      await allTabs.press("Enter");
      await expectPopoverInPanel(menu);
      await expect(menu.getByRole("button").first()).toBeFocused();
      await expect(menu.getByRole("button", { name: "First.md", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(allTabs).toBeFocused();
      const split = actions.getByRole("button", { name: "分屏", exact: true });
      const picker = actions.getByRole("dialog", { name: "选择分屏标签", exact: true });
      await split.click();
      await expectPopoverInPanel(picker);
      await expect(picker.getByRole("checkbox", { name: "Second.md", exact: true })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(picker).toHaveCount(0);
      await expect(split).toBeFocused();
    };
    await expect(sidePanel).toBeVisible();
    const closeTab = sidePanel.getByRole("button", { name: "关闭新标签页", exact: true });
    await expect(closeTab).toBeVisible();
    for (const width of [1240, 950, 761]) {
      await page.setViewportSize({ width, height: 780 });
      await clear();
      await expectToolbarLayout(true);
      // A clipped tab can pass toBeVisible() and click() can scroll it into view.
      // Check the label and the close target before any interaction.
      await expect.poll(() => closeTab.evaluate(close => {
        const tabs = close.closest(".workbench-tabs")!.getBoundingClientRect();
        const tab = close.previousElementSibling!.getBoundingClientRect();
        const box = close.getBoundingClientRect();
        return tab.left >= tabs.left && box.right <= tabs.right
          && close.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })).toBe(true);
    }
    await closeTab.click();
    await expect(sidePanel).toHaveCount(0);
    await page.setViewportSize({ width: 1240, height: 780 });
    await click("侧边栏");
    await expect(sidePanel).toBeVisible();
    const notes = ["First", ...Array.from({ length: 6 }, (_, index) => `Long layout fixture tab ${index + 1}`), "Second"];
    await sidePanel.locator('input[accept^=".md"]').setInputFiles(notes.map(name => ({
      name: `${name}.md`, mimeType: "text/markdown", buffer: Buffer.from(`# ${name}\n`),
    })));
    await expect(sidePanel.getByRole("tab", { name: "Second.md", exact: true })).toHaveAttribute("aria-selected", "true");
    await page.setViewportSize({ width: 761, height: 780 });
    await expectToolbarLayout(true);
    await checkDisclosures();
    await clear();
    await page.setViewportSize({ width: 1440, height: 780 });
    const divider = sidePanel.getByRole("separator", { name: "调整工作台宽度", exact: true });
    await divider.press("End");
    await expectToolbarLayout(false);
    await expect.poll(() => toolbar.getByRole("tablist").evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
    await checkDisclosures();
    await clear();
    await actions.getByRole("button", { name: "展开到主区", exact: true }).click();
    await expect(sidePanel).toHaveClass(/workbench-wide/);
    await expectToolbarLayout(false);
    await checkDisclosures();
    await clear();
    await actions.getByRole("button", { name: "返回右侧", exact: true }).click();
    await sidePanel.getByRole("tab", { name: "文件", exact: true }).click();
    const files = page.locator("aside.workspace-files-panel");
    await expect(files).toBeVisible();
    const filesToolbar = files.locator(".side-panel-tabrow");
    await expect(filesToolbar.getByRole("tab", { name: "文件", exact: true })).toHaveAttribute("aria-selected", "true");
    await expectToolbarLayout(false, filesToolbar);
    await expect.poll(() => filesToolbar.getByRole("tablist").evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
    await clear();
    await page.setViewportSize({ width: 761, height: 780 });
    await expectToolbarLayout(true, filesToolbar);
    await clear();
    await filesToolbar.getByRole("button", { name: "返回聊天", exact: true }).press("Enter");
    await expect(files).toBeHidden();
    await expect(header.getByRole("button", { name: "侧边栏", exact: true })).toBeFocused();
    await page.setViewportSize({ width: 1240, height: 780 });
    await page.evaluate(() => { document.documentElement.dataset.windowFullscreen = "true"; });
    await expect(header).toHaveCSS("padding-right", "16px");
    await page.evaluate(() => { delete document.documentElement.dataset.windowFullscreen; });
    for (const width of [900, 600, 1240]) {
      await page.setViewportSize({ width, height: 780 });
      await clear();
    }
    await click("打开 Team work");
    await expect(page.locator(".teamwork-topbar")).toBeVisible();
    await expect(page.locator(".teamwork-topbar")).toHaveCSS("margin-right", "144px");
    await clear();
  } finally {
    await context.close();
    await fixture.closeHub(hub);
  }
});
