import { expect, test } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";

test.use({ serviceWorkers: "block", hasTouch: true, isMobile: true, viewport: { width: 390, height: 800 } });
let server: Awaited<ReturnType<typeof createServer>>;
let url: string;
test.beforeAll(async () => {
  server = await createServer({
    optimizeDeps: { entries: ["e2e/fixtures/teamwork-canvas.tsx"] },
    server: { port: 0, host: "127.0.0.1", hmr: false },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0] + "e2e/fixtures/teamwork-canvas.html?phoneView=1&lang=zh&";
});
test.afterAll(async () => { await server.close(); });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    for (const event of ["teamwork-fixture-saved", "teamwork-fixture-send", "teamwork-inline-submit"]) {
      window.addEventListener(event, e => {
        document.body.dataset[event.split("-").at(-1)!] =
          (document.body.dataset[event.split("-").at(-1)!] ?? "") + JSON.stringify((e as CustomEvent).detail);
      });
    }
  });
});

test("phone edits only the goal and leaves the desktop graph intact", async ({ page }) => {
  await page.goto(url + "liveRun=1");
  await expect(page.getByText("流程仅限电脑编辑")).toBeVisible();
  await expect(page.locator(".teamwork-phone-header small")).toHaveText("2 个 Bot · 2 台主机");
  await expect(page.locator(".teamwork-node")).toHaveCount(2);
  await expect(page.locator(".teamwork-port, .teamwork-topbar, .teamwork-palette, .teamwork-inspector")).toHaveCount(0);
  await page.locator(".teamwork-node").first().tap();
  await page.keyboard.press("Delete");
  await expect(page.locator(".teamwork-node")).toHaveCount(2);
  const goal = page.locator(".teamwork-goal-input");
  await goal.fill("只调整本次目标");
  await goal.press("Enter");
  await expect(goal).toHaveValue("只调整本次目标\n");
  await goal.fill("只调整本次目标");
  await page.getByRole("button", { name: "返回工作流列表" }).tap();
  await page.getByRole("button", { name: "保存并离开" }).tap();
  const body = page.locator("body");
  await expect(body).toHaveAttribute("data-saved", /只调整本次目标/);
  const data = JSON.parse((await body.getAttribute("data-saved"))!);
  expect(data).toMatchObject({
    id: "tw_live_flow", draftGoal: "只调整本次目标", layoutPreset: "horizontal",
    nodes: [{ id: "node_mac_arch", x: 100, y: 180 }, { id: "node_win_build", x: 520, y: 180 }],
    edges: [{ id: "edge_live_1", maxRounds: 3 }, { id: "edge_live_back", maxRounds: 3 }],
  });
  await expect(body).not.toHaveAttribute("data-send");
});

test("phone never substitutes the first saved workflow for a missing selection", async ({ page }) => {
  await page.goto(url + "missingWorkflow=1&seeded=1");
  await expect(page.getByText("工作流不可用，请返回列表重试。")).toBeVisible();
  await expect(page.locator(".teamwork-node")).toHaveCount(0);
  await expect(page.locator(".teamwork-command-row .is-primary:enabled")).toHaveCount(0);
});

// Each URL seeds a different Host history for the same workflow ID. Use fresh
// contexts so an unacknowledged terminal write cannot leak into another fixture.
test("phone runs saved work through both steps", async ({ page }) => {
  await page.goto(url + "liveRun=1");
  await page.locator(".teamwork-goal-input").fill("核对方案");
  await page.getByRole("button", { name: "开始执行" }).tap();
  await expect(page.locator("body")).toHaveAttribute("data-send", /conv_arch/);
  await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2, { timeout: 16000 });
  await expect(page.locator("body")).toHaveAttribute("data-send", '"conv_arch""conv_build"');
});

test("phone resumes only the confirmed unsent step", async ({ page }) => {
  await page.goto(url + "disconnect=unsent");
  await expect(page.locator(".teamwork-phone-zoom")).toHaveCSS("height", "0px");
  await page.locator(".teamwork-node-continue").tap();
  await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2);
  await expect(page.locator("body")).toHaveAttribute("data-send", '"conv_build"');
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("phone does not replay a delivery with an uncertain outcome", async ({ page }) => {
  await page.goto(url + "disconnect=sent");
  await expect(page.locator(".teamwork-node.is-disconnected")).toBeVisible();
  await expect(page.locator(".teamwork-node-continue")).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveAttribute("data-send");
});

test("phone answers a branch question and can stop without editing a running workflow", async ({ page }) => {
  await page.goto(url + "inlineQuestions=1&showcase=1");
  await page.locator(".teamwork-waiting-pill").tap();
  const card = page.getByTestId("teamwork-focus-card");
  await card.getByLabel("60 秒快节奏", { exact: true }).check();
  await card.getByLabel("先看成片再手动确认", { exact: true }).check();
  await card.locator('textarea[name="q0_other"]').fill("保留开场");
  await card.getByRole("button", { name: "提交并继续" }).tap();
  await expect(page.locator("body")).toHaveAttribute("data-submit", /保留开场/);
  await expect(page.locator(".teamwork-waiting-pill")).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".teamwork-goal-input:enabled")).toHaveCount(0);
  await page.locator(".teamwork-command-row .is-danger").tap();
  await expect(page.locator(".teamwork-stop-note")).toBeVisible();
});

test("long phone flow pans from a node, pinches, keeps zoom and opens a step from overview", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(url + "liveRun=1&longPhone=1&theme=dark");
  const level = page.locator(".teamwork-phone-zoom__level");
  await expect(page.locator(".teamwork-node")).toHaveCount(16);
  await expect(level).toBeEnabled();
  const first = page.locator('[data-node-id="step_0"]');
  const rect = (await first.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", ...touchPoints: { x: number; y: number }[]) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  const y = rect.y + rect.height / 2;
  await touch("touchStart", { x: 160, y });
  await touch("touchMove", { x: 160, y: y - 44 });
  await touch("touchEnd");
  await expect.poll(async () => (await first.boundingBox())!.y).toBeLessThan(rect.y - 30);
  const increase = page.getByRole("button", { name: "放大画布" });
  await expect(increase).toHaveCount(0);
  const plane = await page.locator(".teamwork-phone-plane").boundingBox();
  const pill = await level.boundingBox();
  expect(pill!.x).toBeGreaterThan(plane!.x + plane!.width / 2);
  expect(pill!.height).toBeGreaterThanOrEqual(44);
  expect(pill!.y + pill!.height).toBeLessThanOrEqual(plane!.y + plane!.height);
  await level.tap();
  await increase.tap();
  await expect(level).toHaveText("110%");
  await page.getByRole("button", { name: "缩小画布" }).tap();
  await expect(level).toHaveText("100%");
  await page.getByRole("button", { name: "100%", exact: true }).tap();
  await expect(increase).toHaveCount(0);
  await touch("touchStart", { x: 110, y: 234 }, { x: 210, y: 234 });
  await touch("touchMove", { x: 80, y: 234 }, { x: 240, y: 234 });
  await touch("touchEnd");
  await expect(level).not.toHaveText("100%");
  await level.tap();
  await page.getByRole("button", { name: "125%", exact: true }).tap();
  await page.reload();
  await expect(level).toHaveText("125%");
  await page.locator(".teamwork-phone-zoom__overview").tap();
  const last = page.locator('[data-node-id="step_15"]');
  await expect(last).toBeInViewport({ ratio: 0.9 });
  await last.tap();
  await expect(level).toHaveText("100%");
  await page.setViewportSize({ width: 800, height: 390 });
  await expect(last).toBeInViewport();
  await expect(page.locator(".teamwork-topbar, .teamwork-port")).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveAttribute("data-saved");
});

test("an older notification cannot redirect the active phone controls to a historical run", async ({ page }) => {
  await page.goto(url + "pastNotice=1&pastGoals=active");
  await expect(page.locator(".teamwork-latest-goal-bar")).toContainText("正在执行当前跨主机发布回归任务");
  await expect(page.locator(".teamwork-command-row .is-danger")).toBeEnabled();
  await page.getByRole("button", { name: "查看历史目标" }).tap();
  await expect(page.locator(".teamwork-past-goal-item.is-current")).toContainText("正在执行当前跨主机发布回归任务");
  await expect(page.locator(".teamwork-past-goal-action")).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveAttribute("data-send");
});

test("a phone can answer a text question without launching another conversation", async ({ page }) => {
  await page.goto(url + "inlineQuestions=1&showcase=1&textReply=1");
  await page.locator(".teamwork-waiting-pill").tap();
  const card = page.getByTestId("teamwork-focus-card");
  await expect(card.locator(".teamwork-focus-open-chat")).toHaveCount(0);
  await card.getByRole("textbox", { name: "回复 Codex" }).fill("暂不发布");
  await card.getByRole("button", { name: "回复并继续" }).tap();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__teamworkTextReplies"))).toEqual([
    { nodeId: "node_publish", messageId: "msg_text_ask", text: "暂不发布" },
  ]);
});

test("phone retains a draft across loss of the workflow host and branch failure", async ({ page }) => {
  await page.goto(url + "inlineQuestions=1&showcase=1");
  const online = (online: boolean) => page.evaluate(online => window.dispatchEvent(
    new CustomEvent("teamwork-inline-host-online", { detail: { hostId: "host_mac", online } })), online);
  await page.locator(".teamwork-waiting-pill").tap();
  const card = page.getByTestId("teamwork-focus-card");
  const note = card.locator('textarea[name="q0_other"]');
  await note.fill("my edit");
  await online(false);
  await expect(card).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("teamwork-inline-terminate-run", {
    detail: { status: "failed", nodeId: "node_mac_arch" },
  })));
  await online(true);
  await page.getByRole("button", { name: "查看草稿" }).tap({ timeout: 5000 });
  await expect(note).toHaveValue("my edit");
  await expect(card.getByRole("button", { name: "提交并继续" })).toBeDisabled();
  await online(false);
  await expect(card).toHaveCount(0);
  await expect(page.locator(".teamwork-focus-collapsed-bar")).toHaveCount(0);
  await online(true);
  await page.getByRole("button", { name: "查看草稿" }).tap();
  await expect(note).toHaveValue("my edit");
  await expect(page.locator("body")).not.toHaveAttribute("data-submit");
});

test("phone keeps a plain text reply during a transient disconnect", async ({ page }) => {
  await page.goto(url + "inlineQuestions=1&showcase=1&textReply=1");
  await page.locator(".teamwork-waiting-pill").tap();
  const card = page.getByTestId("teamwork-focus-card");
  const reply = card.getByRole("textbox", { name: "回复 Codex" });
  await reply.fill("未发送的文字");
  for (const online of [false, true]) {
    await page.evaluate(online => window.dispatchEvent(new CustomEvent("teamwork-inline-host-online", {
      detail: { hostId: "host_mac", online },
    })), online);
    if (!online) await expect(card).toHaveCount(0);
  }
  await page.getByRole("button", { name: "继续作答" }).tap();
  await expect(reply).toHaveValue("未发送的文字");
  await card.getByRole("button", { name: "回复并继续" }).tap();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__teamworkTextReplies"))).toEqual([
    { nodeId: "node_publish", messageId: "msg_text_ask", text: "未发送的文字" },
  ]);
});

test("phone freezes the failed branch without replacing its draft with a sibling", async ({ page }) => {
  await page.goto(url + "inlineQuestions=1&multiWaiting=1");
  await page.locator(".teamwork-waiting-pill").tap();
  const card = page.getByTestId("teamwork-focus-card");
  const note = card.locator('textarea[name="q1_other"]');
  await note.fill("first branch");
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("teamwork-inline-terminate-run", {
    detail: { status: "failed", nodeId: "node_mac_arch", branchOnly: true },
  })));
  await expect(card.getByRole("button", { name: "提交并继续" })).toBeDisabled();
  await expect(note).toHaveValue("first branch");
  await card.getByRole("button", { name: "先收起" }).tap();
  await page.locator(".teamwork-waiting-pill").tap();
  await expect(card).toContainText("Windows 编译测试");
  await expect(page.locator("body")).not.toHaveAttribute("data-submit");
});

test("phone initially frames two parallel steps when both fit", async ({ page }) => {
  await page.goto(url + "liveRun=1&boundTitles=1");
  await expect(page.locator(".teamwork-node")).toHaveCount(2);
  await expect(page.locator(".teamwork-node").last()).toBeInViewport({ ratio: 0.99 });
  await expect(page.locator(".teamwork-node").first()).toBeInViewport({ ratio: 0.99 });
});

test("phone overview skips nested buttons during keyboard navigation", async ({ page }) => {
  await page.goto(url + "disconnect=unsent");
  await page.locator(".teamwork-phone-zoom__overview").tap();
  const action = page.locator("[data-teamwork-phone-overview] .teamwork-node-continue");
  await expect(action).toBeVisible();
  await action.evaluate(el => el.focus());
  await expect(action).not.toBeFocused();
  const node = page.locator(".teamwork-node").filter({ has: page.locator(".teamwork-node-continue") });
  await node.press("Enter");
  await expect(page.locator("[data-teamwork-phone-overview]")).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveAttribute("data-send");
  await page.locator(".teamwork-node-continue").press("Enter");
  await expect(page.locator("body")).toHaveAttribute("data-send", '"conv_build"');
});
