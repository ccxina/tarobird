import { expect, test, type Page } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";

test.use({ serviceWorkers: "block", viewport: { width: 1440, height: 900 } });

const titles = ["架构方案评审", "Windows 编译测试", "发布说明汇总"];
const goalText = "检查模拟架构方案，记录兼容性验证结果和待确认事项。";
const draftGoal = goalText + "\n整理回归清单，并标出需要人工签核的模拟事项。";
const goalField = (page: Page) => page.getByLabel("Team work 总任务目标");
const modeField = (page: Page) => page.getByRole("combobox", { name: "运行模式" });

async function addNodes(page: Page) {
  for (const title of titles) await page.locator(".teamwork-palette-item").filter({ hasText: title }).getByRole("button").click();
  await page.getByRole("button", { name: "环形围坐" }).click();
  await expect(page.locator(".teamwork-node")).toHaveCount(3);
  await expect(page.locator(".teamwork-node.is-animating-layout")).toHaveCount(0);
}

async function connect(page: Page, from: number, to: number, count: number) {
  const node = (index: number) => page.locator(".teamwork-node").filter({ hasText: titles[index] });
  const port = (await node(from).locator(".teamwork-port-right").boundingBox())!;
  const target = (await node(to).boundingBox())!;
  await page.mouse.move(port.x + port.width / 2, port.y + port.height / 2);
  await page.mouse.down();
  await expect(page.locator(".teamwork-edge-draft")).toHaveCount(1);
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 6 });
  await expect(node(to)).toHaveClass(/is-connect-target/);
  await page.mouse.up();
  await expect(page.locator(".teamwork-edge-pill")).toHaveCount(count);
}

async function observeDispatch(page: Page) {
  await page.addInitScript(() => {
    const deliveries: string[] = [];
    window.addEventListener("teamwork-fixture-send", event => deliveries.push((event as CustomEvent<string>).detail));
    Object.assign(window, { deliveries });
  });
  return () => page.evaluate(() => (window as unknown as { deliveries: string[] }).deliveries);
}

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
test.afterAll(async () => { await server.close(); });

const unsavedDraftMessage = "草稿未保存，输入内容仍在编辑器中。";
const oldHostSuggestion = "如果主机版本较旧，请更新主机后再保存。";

test("draft goal save rejection keeps the new draft open and unsaved", async ({ page }) => {
  const deliveries = await observeDispatch(page);
  await page.goto(`${baseUrl}?blank=1&draftSaveError=legacy`);
  const save = page.getByRole("button", { name: "保存", exact: true });
  const name = page.getByRole("textbox", { name: "工作流名称" });
  await name.fill("模拟工作流");
  await goalField(page).fill(draftGoal);
  await expect(save).toBeEnabled();
  await save.press("Enter");

  const alert = page.getByRole("alert");
  await expect(alert).toContainText(unsavedDraftMessage);
  await expect(alert).toContainText(oldHostSuggestion);
  await expect(alert).toContainText("离开前可先复制总目标留存。");
  await expect(goalField(page)).toHaveValue(draftGoal);
  await expect(name).toHaveValue("模拟工作流");
  await expect(save).toBeEnabled();
  await expect(page.getByText("Team work 草稿已保存", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Team work 工作流已保存", { exact: true })).toHaveCount(0);
  expect(await deliveries()).toEqual([]);
});

test("draft goal save preserves a legacy goal-free save and blocks leaving after a rejected update", async ({ page }) => {
  await page.goto(`${baseUrl}?blank=1&draftSaveError=legacy`);
  const name = page.getByRole("textbox", { name: "工作流名称" });
  await name.fill("模拟工作流");
  await page.getByRole("button", { name: "保存", exact: true }).press("Enter");
  await expect(page.getByText("Team work 工作流已保存", { exact: true })).toBeVisible();
  await expect(goalField(page)).toHaveValue("");

  await name.fill("模拟工作流修改");
  await goalField(page).fill(draftGoal);
  await page.getByRole("button", { name: "返回聊天" }).press("Enter");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "保存并离开" }).press("Enter");
  await expect(dialog.getByRole("alert")).toContainText(unsavedDraftMessage);
  await expect(page.getByTestId("closed-state")).toHaveCount(0);
  await dialog.getByRole("button", { name: "继续编辑" }).press("Enter");
  await expect(name).toHaveValue("模拟工作流修改");
  await expect(goalField(page)).toHaveValue(draftGoal);
  await expect(page.getByRole("button", { name: "保存", exact: true })).toBeEnabled();
});

test("draft goal save still persists a goal-only draft when accepted by the Host", async ({ page }) => {
  await page.goto(`${baseUrl}?blank=1`);
  await goalField(page).fill(draftGoal);
  await page.getByRole("button", { name: "保存", exact: true }).press("Enter");
  await expect(page.getByText("Team work 草稿已保存", { exact: true })).toBeVisible();
  await page.getByTestId("remount").press("Enter");
  await expect(goalField(page)).toHaveValue(draftGoal);
  await expect(page.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
});

for (const { name, error, goal, message } of [
  { name: "goal-free validation error", error: "invalid", goal: "", message: "invalid_request" },
  { name: "workflow limit", error: "limit", goal: draftGoal, message: "teamwork_limit" },
]) {
  test(`draft goal save retains the ordinary message for a ${name}`, async ({ page }) => {
    await page.goto(`${baseUrl}?blank=1&draftSaveError=${error}`);
    await page.getByRole("textbox", { name: "工作流名称" }).fill("模拟工作流");
    await goalField(page).fill(goal);
    await page.getByRole("button", { name: "保存", exact: true }).press("Enter");
    await expect(page.getByRole("alert")).toHaveText(message);
    await expect(goalField(page)).toHaveValue(goal);
  });
}

test("saves the reported cycle and goal, then runs after a bounded repair", async ({ page }, info) => {
  const deliveries = await observeDispatch(page);
  await page.goto(`${baseUrl}?blank=1&draftFixture=1`);
  await addNodes(page);
  await connect(page, 0, 1, 1);
  await connect(page, 1, 2, 2);
  await connect(page, 2, 0, 3);
  await connect(page, 0, 2, 4);
  const permissions = page.getByRole("region", { name: "跨主机通信权限检查" });
  await expect(permissions).toContainText("跨主机通信权限已全部就绪");
  await goalField(page).fill(draftGoal);
  const cycle = page.locator(".teamwork-cycle-notice");
  await page.getByRole("button", { name: "开始执行" }).click();
  await expect(cycle).toHaveAttribute("role", "alert");
  await expect(cycle).toContainText("任务没有启动。");
  await expect(cycle).toContainText(titles.concat(titles[0]!).join(" → "));
  await expect(cycle).toContainText("在「会话关系」里选「审查回路」并设置「最大返工次数」，或删除这条线。也可以先保存草稿。");
  await expect(cycle).not.toContainText(/teamwork_unbounded_cycle|edges|\[\{/);
  await expect(page.locator(".teamwork-edge-pill.is-unbounded-cycle")).toHaveCount(3);
  await expect(page.locator(".teamwork-edge-pill.is-unbounded-cycle.is-selected")).toHaveCount(1);
  await page.screenshot({ path: info.outputPath("cycle-guidance.png") });

  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("Team work 草稿已保存", { exact: true })).toBeVisible();
  await modeField(page).selectOption("watch");
  await page.getByRole("button", { name: "启动监听流" }).click();
  await expect(cycle).toContainText("任务没有启动。");
  await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "返回聊天" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "保存并离开" }).click();
  await expect(page.getByTestId("closed-state")).toBeVisible();
  expect(await deliveries()).toEqual([]);

  await page.getByRole("button", { name: "Reopen fixture" }).click();
  await expect(goalField(page)).toHaveValue(draftGoal);
  await expect(modeField(page)).toHaveValue("watch");
  await expect(page.locator(".teamwork-node")).toHaveCount(3);
  await expect(page.locator(".teamwork-edge-pill")).toHaveCount(4);
  await cycle.getByRole("button", { name: `打开连线 ${titles[2]} → ${titles[0]}` }).click();
  const inspector = page.getByRole("region", { name: "连线任务安排" });
  await expect(inspector).toBeVisible();
  await inspector.getByRole("combobox", { name: "会话关系" }).selectOption("review_loop");
  await expect(inspector.getByLabel("最大返工次数")).toBeVisible();
  await expect(cycle).toHaveCount(0);
  await modeField(page).selectOption("manual");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("Team work 草稿已保存", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "开始执行" }).click();
  await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(3, { timeout: 15000 });
  expect(await deliveries()).toEqual(expect.arrayContaining(["conv_arch", "conv_build", "conv_sum"]));
});

test("retains a local draft after a failed save and isolates it by owner and host", async ({ page }) => {
  const fixture = `${baseUrl}?legacyStorage=1&draftFixture=1`;
  await page.goto(`${fixture}&blank=1`);
  await addNodes(page);
  await connect(page, 0, 1, 1);
  await connect(page, 1, 2, 2);
  await connect(page, 2, 0, 3);
  await goalField(page).fill(draftGoal);
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    let fail = true;
    window.addEventListener("teamwork-fixture-retry", () => { fail = false; }, { once: true });
    Storage.prototype.setItem = function (key: string, value: string) {
      if (fail && key.startsWith("tarobird:teamwork:workflows:")) throw new DOMException("Fixture storage is full", "QuotaExceededError");
      original.call(this, key, value);
    };
  });
  await page.getByRole("button", { name: "返回聊天" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "保存并离开" }).click();
  await expect(dialog.getByRole("alert")).toContainText("无法写入 Team work 本地存储");
  await expect(page.getByText("Team work 草稿已保存", { exact: true })).toHaveCount(0);
  await expect(goalField(page)).toHaveValue(draftGoal);
  await page.evaluate(() => window.dispatchEvent(new Event("teamwork-fixture-retry")));
  await dialog.getByRole("button", { name: "保存并离开" }).click();
  await expect(page.getByTestId("closed-state")).toBeVisible();

  for (const scope of ["&fixtureOwner=other_owner", "&fixtureHost=win", ""]) {
    await page.goto(fixture + scope);
    await expect(goalField(page)).toHaveValue(scope ? "" : draftGoal);
    await expect(page.locator(".teamwork-edge-pill")).toHaveCount(scope ? 0 : 3);
  }
});

test("repairing one loaded cycle still points to the other one", async ({ page }) => {
  await page.goto(`${baseUrl}?layout=cycles`);
  const cycle = page.locator(".teamwork-cycle-notice");
  const start = page.getByRole("button", { name: "开始执行" });
  const relation = page.getByRole("region", { name: "连线任务安排" }).getByRole("combobox", { name: "会话关系" });
  await start.click();
  await expect(cycle).toContainText("审查方案 → 整理结果 → 审查方案");
  await expect(cycle.getByRole("button")).toHaveAccessibleName("打开连线 整理结果 → 审查方案");
  await relation.selectOption("review_loop");
  await expect(cycle).toContainText("拟定方案 → 审查方案 → 拟定方案");
  await expect(page.locator(".teamwork-edge-pill.is-unbounded-cycle")).toHaveCount(2);
  await start.click();
  await expect(cycle).toContainText("任务没有启动。");
  await relation.selectOption("review_loop");
  await expect(cycle).toHaveCount(0);
});

test("the overall goal grows, caps its height and accepts multiline text and IME", async ({ page }, info) => {
  const deliveries = await observeDispatch(page);
  await page.goto(`${baseUrl}?blank=1&draftFixture=1`);
  await addNodes(page);
  await connect(page, 0, 1, 1);
  await connect(page, 1, 2, 2);
  const goal = goalField(page);
  const start = page.getByRole("button", { name: "开始执行" });
  const measure = () => goal.evaluate(el => ({ height: el.clientHeight, scrollHeight: el.scrollHeight }));
  const measurements = [];
  for (const [width, height] of [[1440, 900], [700, 650], [700, 460]] as const) {
    await page.setViewportSize({ width, height });
    // On narrow desktops the open assistant occupies the canvas, including the
    // command bar. Return to the canvas before testing its real click targets.
    if (width === 700 && height === 650) {
      await page.getByRole("button", { name: "收起编辑助手" }).click();
      await expect(page.locator(".teamwork-assistant-launcher")).toBeVisible();
    }
    await goal.fill("检查模拟方案");
    const short = (await measure()).height;
    await goal.fill(goalText + "先汇总三份模拟测试报告，分别检查桌面布局、连接状态和交接结果。记录每项检查的预期行为、实际表现与复测方法，并为后续评审保留一份可复用的检查清单。");
    await expect.poll(async () => (await measure()).height).toBeGreaterThan(short);
    const wrapped = (await measure()).height;
    await start.click({ trial: true });
    if (height !== 460) await page.locator(".teamwork-command-bar").screenshot({ path: info.outputPath(`goal-${width}.png`) });
    await goal.fill(`${goalText}\n`.repeat(40));
    const capped = await measure();
    expect(capped.height).toBeLessThanOrEqual(220);
    expect(capped.scrollHeight).toBeGreaterThan(capped.height);
    expect(await goal.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; })).toBeGreaterThan(0);
    const box = (await start.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
    await start.click({ trial: true });
    measurements.push({ width, viewportHeight: height, short, wrapped, ...capped });
  }
  expect(measurements[2]!.height).toBeLessThan(measurements[1]!.height);
  await info.attach("goal-layout.json", { body: JSON.stringify(measurements), contentType: "application/json" });

  await goal.fill("模拟目标");
  await goal.press("End");
  await goal.press("Shift+Enter");
  await expect(goal).toHaveValue("模拟目标\n");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "中文候选", selectionStart: 4, selectionEnd: 4 });
  await goal.evaluate(el => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, isComposing: true })));
  expect(await deliveries()).toEqual([]);
  await cdp.send("Input.insertText", { text: "中文确认" });
  await expect(goal).toHaveValue("模拟目标\n中文确认");
  expect(await deliveries()).toEqual([]);
  await goal.press("Enter");
  await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(3, { timeout: 15000 });
});
