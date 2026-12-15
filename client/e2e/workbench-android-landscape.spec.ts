import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { mobileHome } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

const portrait = { width: 344, height: 882 };
const landscape = { width: 882, height: 344 };
const chatTitle = "第四主机验收对话";
const draft = "这份工作台草稿尚未发送";
const workspace = (page: Page) => page.locator(".host-workspace:not([hidden])");
const sidebar = (page: Page) => workspace(page).locator(".sidebar");
const files = (page: Page) => workspace(page).locator(".workspace-files-panel");
const rail = (page: Page) => workspace(page).getByRole("complementary", { name: "会话工作区", exact: true });
const button = (page: Page, name: string | RegExp) => workspace(page).getByRole("button", { name, exact: true });
const workbench = (page: Page) => workspace(page).getByRole("complementary", { name: "工作台", exact: true });
const editor = (page: Page) => workspace(page).getByRole("textbox", { name: "消息", exact: true });

test.use({ hasTouch: true, isMobile: true, serviceWorkers: "block", reducedMotion: "reduce", viewport: { width: 1200, height: 760 } });

const layout = test.extend<{ fourHosts: void }>({
  fourHosts: [async ({ page }, use) => {
    // Emulate the Android presentation signal while keeping real browser pairing/transport.
    await page.addInitScript(() => {
      if (sessionStorage.getItem("androidPresentation") !== "1") return;
      window.addEventListener("DOMContentLoaded", () => {
        const { Capacitor } = window as Window & { Capacitor: { getPlatform(): string } };
        Capacitor.getPlatform = () => "android";
        document.documentElement.dataset.platform = "android";
        document.documentElement.dataset.nativeInsets = "android";
      }, { once: true });
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "workbench-android-landscape-"));
    const hubs: HubServer[] = [];
    try {
      for (const number of [1, 2, 3, 4]) {
        const first = hubs[0];
        const hub = await HubServer.start({ stateDir: path.join(root, `host-${number}`),
          ...(first ? { origins: [first.url] } : { clientDir: path.resolve("dist") }) });
        hubs.push(hub);
        await hub.profile.update({ name: `Fixture Host ${number}`, revision: 0 });
        await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort,online) VALUES('example','示例助手','fixture','codex','gpt-5.4','xhigh',1)");
        await hub.store.createConversation("owner", ["example"], number === 4 ? chatTitle : `示例对话 ${number}`, `chat-${number}`);
        if (first) await clickAppAction(page, "连接另一台主机");
        else await page.goto(hub.url);
        await page.getByLabel("主机名称", { exact: true }).fill(`Fixture Host ${number}`);
        await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
        await preparePairing(page, hub);
        await page.getByLabel("设备名称", { exact: true }).fill("Fixture Android");
        await page.getByRole("button", { name: "配对此设备", exact: true }).click();
        await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
        await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
        await expect(workspace(page).locator(".connection-pill.online")).toBeAttached();
      }
      await expect(sidebar(page).getByLabel("筛选运行主机", { exact: true }).locator("option")).toHaveCount(5);
      await page.evaluate(() => sessionStorage.setItem("androidPresentation", "1"));
      await page.reload();
      await expect(workspace(page).locator(".connection-pill.online")).toBeAttached();
      await sidebar(page).locator(".conversation-row").filter({ hasText: chatTitle }).tap();
      await expect(workspace(page).getByRole("heading", { name: chatTitle, exact: true })).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("data-platform", "android");
      await editor(page).fill(draft);
      await use();
    } finally {
      await page.close();
      await Promise.all(hubs.map(hub => hub.close()));
      await rm(root, { recursive: true, force: true });
    }
  }, { timeout: 90_000 }],
});

async function expectDraftAndSend(page: Page) {
  const composer = editor(page);
  await expect(composer).toHaveValue(draft);
  const send = workspace(page).locator(".composer .send-button");
  await expect(send).toBeEnabled();
  for (const [label, control] of [["draft editor", composer], ["Send", send]] as const) {
    await expect(control, label).toBeInViewport({ ratio: 1 });
    await expect.poll(() => control.evaluate(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }), { message: `${label} receives a touch at its center` }).toBe(true);
  }
}

async function expectWorkbenchOpen(page: Page) {
  if (page.viewportSize()!.width === landscape.width) {
    await expect(button(page, "侧边栏")).toHaveAttribute("aria-expanded", "true");
  }
  await expect(workbench(page)).toBeVisible();
  await expect(workbench(page).getByRole("button", { name: "白板", exact: true })).toBeVisible();
}

const returnToChat = (panel: Locator) => panel.getByRole("button", { name: "返回聊天", exact: true });

layout("opens Workbench directly after a portrait cold start on the fourth host", async ({ page, fourHosts: _ }) => {
  await page.setViewportSize(landscape);
  await button(page, "侧边栏").tap();
  await expectWorkbenchOpen(page);

  for (let start = 0; start < 2; start++) {
    await page.setViewportSize(portrait);
    await page.reload();
    await expect(mobileHome(page)).toBeVisible();
    await page.setViewportSize(landscape);
    await expect(workspace(page).getByRole("heading", { name: chatTitle, exact: true })).toBeVisible();
    await expect(editor(page)).toHaveValue(draft);
    await expect(button(page, "侧边栏")).toHaveAttribute("aria-expanded", "false");
    await button(page, "侧边栏").tap();
    await expectWorkbenchOpen(page);
    await expectDraftAndSend(page);
  }

  await page.setViewportSize(portrait);
  await expectWorkbenchOpen(page);
  await returnToChat(workbench(page)).tap();
  await expect(workbench(page)).toBeHidden();
  await expectDraftAndSend(page);
  await button(page, "打开会话列表").tap();
  await expect(mobileHome(page)).toBeVisible();
});

layout("keeps the draft and Send reachable beside Workbench at 882 × 344", async ({ page, fourHosts: _ }) => {
  await page.setViewportSize(landscape);
  await expect(sidebar(page)).toBeVisible();
  await button(page, "侧边栏").tap();
  await expectWorkbenchOpen(page);
  await expect.soft(sidebar(page)).toBeHidden({ timeout: 1_500 });
  await expectDraftAndSend(page);

  await button(page, "展开侧栏").tap();
  await expect(workbench(page)).toBeHidden();
  await expect(sidebar(page)).toBeVisible();
  await expectDraftAndSend(page);

  await button(page, "收起侧栏").tap();
  await button(page, "侧边栏").tap();
  await expectWorkbenchOpen(page);
  await returnToChat(workbench(page)).tap();
  await expect(workbench(page)).toBeHidden();
  await expect(sidebar(page)).toBeHidden();
  await expectDraftAndSend(page);
  await button(page, "展开侧栏").tap();
  await expect(sidebar(page)).toBeVisible();

  await button(page, "侧边栏").tap();
  await workbench(page).getByRole("tab", { name: "文件", exact: true }).tap();
  await expect(files(page)).toBeVisible();
  await expect(sidebar(page)).toBeHidden();
  await expectDraftAndSend(page);
  await files(page).getByRole("button", { name: "新标签页", exact: true }).tap();
  await expectWorkbenchOpen(page);
  await expect(files(page)).toBeHidden();
  await expectDraftAndSend(page);

  // The chat toggle restores the covered panel. Expanding the
  // directory gives it room even when the rail was covering Workbench.
  await button(page, "会话工作区").tap();
  await expect(rail(page)).toBeVisible();
  await expect(workbench(page)).toBeHidden();
  await button(page, "会话工作区").tap();
  await expectWorkbenchOpen(page);
  await button(page, "会话工作区").tap();
  await expect(rail(page)).toBeVisible();
  await button(page, "展开侧栏").tap();
  await expect(rail(page)).toBeHidden();
  await expect(workbench(page)).toBeHidden();
  await expect(sidebar(page)).toBeVisible();
  await expectDraftAndSend(page);

  await button(page, "侧边栏").tap();
  await expectWorkbenchOpen(page);
  await page.setViewportSize({ width: landscape.width, height: 480 });
  await expect(sidebar(page)).toBeHidden();
  await page.setViewportSize({ width: landscape.width, height: 481 });
  await expect(workbench(page)).toBeVisible();
  await expect(sidebar(page)).toBeVisible();
});
