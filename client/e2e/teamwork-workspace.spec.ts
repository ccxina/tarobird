import { expect, test } from "@playwright/test";
import path from "node:path";
import { createServer } from "./fixtures/vite.js";

test.use({ serviceWorkers: "block" });

test.describe("Team work visual multi-session workflow canvas", () => {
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

  test("adds conversations & Bots across hosts, connects edges, authorizes cross-host checkbox inline, switches layouts, uses Undo/Redo & MiniMap, and opens Legacy Agent Bus", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));
    await page.goto(`${baseUrl}?seeded=1&srvOffline=1`);

    // 1. Seeded cross-host workflow renders with live states: running, completed, pending approval, disconnected!
    await expect(page.getByRole("region", { name: "Team work" })).toBeVisible();
    await expect(page.locator(".teamwork-node")).toHaveCount(4);
    await expect(page.locator(".teamwork-minimap")).toBeVisible();
    await expect(page.locator(".teamwork-approval-callout")).toBeVisible();

    // 2. Cross-host exact-direction permission bar flags missing Studio Mac Codex -> Build PC Claude grant and lets user toggle inline!
    const permBar = page.getByRole("region", { name: "跨主机通信权限检查" });
    await expect(permBar).toBeVisible();
    const missingCheckbox = permBar.locator('input[type="checkbox"]').first();
    await expect(missingCheckbox).not.toBeChecked();
    await missingCheckbox.check();
    await expect(missingCheckbox).toBeChecked();
    await expect(page.getByText(/已开启跨主机通信/)).toBeVisible();

    // 3. Click an edge pill to open Edge Task Inspector and arrange task inline
    await page.locator(".teamwork-edge-pill").first().click();
    const inspector = page.getByRole("region", { name: "连线任务安排" });
    await expect(inspector).toBeVisible();
    await inspector.locator("textarea").fill("验证构建并输出覆盖率报告");

    // 4. Switch layout presets smoothly (Ring -> Vertical -> Tidy -> Horizontal)
    await page.getByRole("button", { name: "环形围坐" }).click();
    await page.getByRole("button", { name: "竖向流" }).click();
    await page.getByRole("button", { name: "自由微整" }).click();
    await page.getByRole("button", { name: "横向流" }).click();

    // 5. Add a Bot node from the left palette (auto-creates a new conversation!) and test Undo/Redo
    await page.getByRole("tab", { name: "新建 Bot 会话" }).click();
    await page.locator(".teamwork-palette-add").first().click();
    await expect(page.locator(".teamwork-node")).toHaveCount(5);

    await page.getByRole("button", { name: "撤销（Ctrl/Cmd+Z）" }).click();
    await expect(page.locator(".teamwork-node")).toHaveCount(4);

    await page.getByRole("button", { name: "重做（Ctrl/Cmd+Shift+Z）" }).click();
    await expect(page.locator(".teamwork-node")).toHaveCount(5);

    // 6. Open Run & Auto-Assumptions Audit drawer and verify auto-resolved AskUserQuestion log
    await page.getByRole("button", { name: /运行与假设/ }).click();
    await expect(page.getByRole("complementary", { name: "运行状态与自动假设审阅" })).toBeVisible();
    await expect(page.getByText("Hub SQLite + 本地兜底（推荐）")).toBeVisible();

    // 7. Open Legacy Agent Bus transition drawer directly from Team work
    await page.getByRole("button", { name: "旧版 Agent Bus" }).click();
    await expect(page.getByRole("complementary", { name: "旧版 Agent Bus" })).toBeVisible();

    // 8. Toggle collapsible left palette for wider canvas view & verify 4-way ports
    await expect(page.locator(".teamwork-node").first().locator(".teamwork-port")).toHaveCount(4);
    await page.getByRole("button", { name: "收起左侧会话栏" }).click();
    await expect(page.getByRole("complementary", { name: "网络会话与 Bot 列表" })).toHaveCount(0);
    await page.getByRole("button", { name: "展开左侧会话栏" }).click();
    await expect(page.getByRole("complementary", { name: "网络会话与 Bot 列表" })).toBeVisible();

    // 9. Click "返回聊天" with unsaved edits triggers leave confirmation dialog
    await page.getByRole("button", { name: "返回聊天" }).click();
    await expect(page.getByText("有未保存的工作流修改")).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("executes a live cross-host run end-to-end: auto-resolves AskUserQuestion, logs assumption, hands off downstream, and exits review_loop early on LGTM", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));
    await page.goto(`${baseUrl}?liveRun=1`);

    await expect(page.locator(".teamwork-node")).toHaveCount(2);
    await page.getByLabel("Team work 总任务目标").fill("完成跨主机架构评审并验证通过");
    await page.getByRole("button", { name: "开始执行" }).click();

    // Wait for both nodes to complete end-to-end (including AskUserQuestion auto-answer + downstream LGTM early exit!)
    await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2, { timeout: 10_000 });

    // Open Run & Assumptions Audit drawer and verify the auto-resolved AskUserQuestion assumption was recorded!
    await page.getByRole("button", { name: /运行与假设/ }).click();
    const drawer = page.getByRole("complementary", { name: "运行状态与自动假设审阅" });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByText("SQLite 持久化（推荐）").first()).toBeVisible();
    await expect(drawer.getByText(/Windows 构建与测试全部通过，LGTM/).first()).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("Watch forwards the group owner's final reply and delivers the next reply after the target is free", async ({ page }) => {
    await page.addInitScript(() => {
      window.addEventListener("teamwork-watch-handoff", event => {
        const handoffs = JSON.parse(document.documentElement.dataset.watchHandoffs ?? "[]") as string[];
        handoffs.push((event as CustomEvent<string>).detail);
        document.documentElement.dataset.watchHandoffs = JSON.stringify(handoffs);
      });
    });
    await page.goto(`${baseUrl}?watchRun=1`);
    await expect(page.locator(".teamwork-node")).toHaveCount(2);
    await page.clock.install();
    await page.getByRole("button", { name: "启动监听流" }).click();
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible();

    const advance = async (phase: string) => {
      await page.evaluate(value => window.dispatchEvent(new CustomEvent("teamwork-watch-fixture", { detail: value })), phase);
      await page.clock.runFor(2500);
    };
    const handoffs = async () => JSON.parse(await page.locator("html").getAttribute("data-watch-handoffs") ?? "[]") as string[];

    await advance("start");
    expect(await handoffs()).toEqual([]);
    await advance("finish-first");
    await expect.poll(handoffs).toEqual([expect.stringContaining("final-first")]);
    expect((await handoffs())[0]).not.toMatch(/wrong-group-bot|intermediate-text|consultation-reply/);
    await advance("finish-second");
    await expect(page.getByText("final-second", { exact: true })).toBeVisible();
    expect(await handoffs()).toHaveLength(1);
    await advance("finish-downstream");
    await expect.poll(handoffs).toEqual([expect.stringContaining("final-first"), expect.stringContaining("final-second")]);
  });

  test("captures light and dark mode screenshots for visual QA", async ({ page }) => {
    const scratchDir = process.env.TEAMWORK_QA_DIR;
    test.skip(!scratchDir, "Requires an explicit screenshot output directory");
    await page.goto(`${baseUrl}?seeded=1&srvOffline=1&theme=light`);
    await expect(page.locator(".teamwork-node")).toHaveCount(4);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(scratchDir!, "teamwork-light.png") });

    await page.goto(`${baseUrl}?seeded=1&srvOffline=1&theme=dark`);
    await expect(page.locator(".teamwork-node")).toHaveCount(4);
    await page.getByRole("button", { name: "环形围坐" }).click();
    await page.waitForTimeout(450);
    await page.getByRole("button", { name: /运行与假设/ }).click();
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(scratchDir!, "teamwork-dark-ring.png") });
  });

  test("checks the receiving Host again before cross-host handoff", async ({ page }) => {
    await page.goto(`${baseUrl}?liveRun=1&revokeBeforeHandoff=1`);
    await expect(page.locator(".teamwork-node")).toHaveCount(2);
    await page.getByLabel("Team work 总任务目标").fill("Run with a grant that changes");
    await page.getByRole("button", { name: "开始执行" }).click();
    await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(1);
    await expect(page.locator(".teamwork-node.is-failed")).toHaveCount(1);
    await page.getByRole("button", { name: /运行与假设/ }).click();
    await expect(page.getByRole("complementary", { name: "运行状态与自动假设审阅" })
      .getByText("teamwork_cross_host_grant_required").first()).toBeVisible();
  });
});
