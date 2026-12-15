import { test, expect, type Page } from "@playwright/test";
import { fixtureInvitation, preparePairing } from "./fixtures/pairing-invite.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";
import { pairingLink } from "../src/pairing-link.js";
import { agyAcpFixture } from "./fixtures/agy-acp.js";

test.use({ serviceWorkers: "block", actionTimeout: 12_000 });

/** Optional: also keep review copies outside the test output directory. */
const reviewDir = process.env.AGY_ACP_UI_SHOTS;

async function shot(page: Page, info: { outputPath(name: string): string }, name: string) {
  await page.mouse.move(0, 0);
  await page.screenshot({ path: info.outputPath(`${name}.png`) });
  if (reviewDir) await page.screenshot({ path: `${reviewDir}/${name}.png` });
}

async function noHorizontalOverflow(page: Page, selector?: string) {
  if (selector) expect(await page.locator(selector).first().evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

for (const english of [false, true]) for (const phone of [false, true]) test(`Antigravity ACP steering choice, tasks, commands and approval mode · ${phone ? "phone" : "desktop"} · ${english ? "en" : "zh"}`, async ({ browser }, info) => {
  const fixture = await agyAcpFixture(english ? "en" : "zh");
  const tr = (zh: string, en: string) => english ? en : zh;
  const context = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1360, height: 900 }, locale: english ? "en-US" : "zh-CN", serviceWorkers: "block", ...(phone ? { isMobile: true, hasTouch: true } : {}) });
  const page = await context.newPage(), errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const tag = `${phone ? "phone" : "desktop"}-${english ? "en" : "zh"}`;
  try {
    await page.goto(fixture.hub.url);
    if (english) {
      const invitation = await fixtureInvitation(fixture.hub);
      await page.getByRole("button", { name: "Paste connection details", exact: true }).click();
      await page.getByLabel("Pairing information", { exact: true }).fill(pairingLink({ v: 1, kind: "connect", hubPublicKey: fixture.hub.auth.publicKey, invite: invitation.invite, routes: [{ name: "Direct", url: fixture.hub.url }] }));
      await page.getByRole("button", { name: "Use pairing information", exact: true }).click();
    } else await preparePairing(page, fixture.hub);
    await page.getByRole("button", { name: tr("配对此设备", "Pair this device"), exact: true }).click();
    const code = page.getByLabel(tr("配对码", "Pairing code"), { exact: true });
    await fixture.hub.auth.approve(await code.innerText(), "local-owner"); await code.waitFor({ state: "hidden" });
    await waitForClientOnline(page);
    const title = fixture.chats[0]!.title;
    if (english && phone) {
      const home = page.locator(".host-workspace:not([hidden]) .mobile-home");
      await home.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Message/ }).click();
      await home.locator(".mh-row").filter({ has: page.getByText(title, { exact: true }) }).click();
      await expect(page.getByRole("heading", { name: title, exact: true, level: 1 })).toBeVisible();
    } else await selectConversation(page, title);

    const input = page.getByRole("textbox", { name: tr("消息", "Message"), exact: true });
    const send = page.getByRole("button", { name: tr("发送消息", "Send message"), exact: true });
    await input.fill(tr("检查构建", "Check the build")); await send.click();
    await expect.poll(() => fixture.turns.length).toBe(1);

    // Steering choice: same control and copy as Claude/Pi while AGY is replying.
    const current = page.locator('.claude-send-choice [data-mode="current"]'), next = page.locator('.claude-send-choice [data-mode="next"]');
    await expect(current).toBeChecked();
    await expect(current).toBeEnabled(); await expect(next).toBeEnabled();
    await input.fill(tr("也跑一下单元测试", "Also run the unit tests"));
    await noHorizontalOverflow(page, ".claude-send-choice");
    await shot(page, info, `${tag}-send-choice`);
    await next.click(); await expect(next).toBeChecked();
    await expect(page.locator(".composer-hint")).toHaveText(tr("等待当前任务结束后再处理", "Process after the current task finishes"));
    await current.click(); await expect(current).toBeChecked();
    await send.click();
    await expect.poll(() => fixture.inputs).toEqual([tr("也跑一下单元测试", "Also run the unit tests")]);
    await expect(input).toHaveValue("");

    // Task panel: the background command is listed, without a per-task stop.
    const trigger = page.getByRole("button", { name: tr("子代理与后台任务", "Subagents & background tasks"), exact: true });
    await expect(trigger).toBeVisible(); await trigger.click();
    const dialog = page.getByRole("dialog", { name: tr("子代理与后台任务", "Subagents & background tasks"), exact: true });
    const task = dialog.getByRole("article", { name: "npm run build -- --watch --mode production", exact: true });
    await expect(task).toContainText(tr("执行中", "Running"));
    await expect(task).toContainText(tr("后台执行", "Running in background"));
    await expect(task.getByRole("button")).toHaveCount(0);
    await noHorizontalOverflow(page, ".engine-tasks-dialog");
    await shot(page, info, `${tag}-tasks`);
    await dialog.getByRole("button", { name: tr("关闭任务列表", "Close task list"), exact: true }).click();

    // Command menu: native AGY commands follow the Host commands with localized copy; Host commands keep one entry.
    const menu = page.locator(".command-menu");
    await input.fill("/g");
    await expect(menu.getByRole("button", { name: /^\/grill-me\s/ })).toContainText(tr("逐题访谈", "Interview me to align on a plan"));
    await expect(menu.getByRole("button", { name: /^\/goal\s/ })).toHaveCount(1);
    await noHorizontalOverflow(page, ".command-menu");
    await shot(page, info, `${tag}-commands`);
    await menu.getByRole("button", { name: /^\/grill-me\s/ }).click();
    await expect(input).toHaveValue("/grill-me "); await input.fill("");

    // Approval mode: Normal for an ACP Bot is per-action approval, not a whole-turn approval.
    fixture.finish(); await expect(page.locator("p", { hasText: tr("本轮已完成。", "This turn is complete.") }).first()).toBeVisible();
    await page.getByRole("button", { name: tr("查看对话详情", "View conversation details"), exact: true }).click();
    await page.getByRole("button", { name: tr("Bot 设置", "Bot settings"), exact: true }).click();
    await page.getByRole("button", { name: tr("调整 Bot 权限", "Adjust Bot permissions"), exact: true }).click();
    const level = page.getByRole("combobox", { name: tr("权限与批准", "Permissions & approvals"), exact: true });
    await expect(level).toHaveValue("normal");
    await expect(level.locator('option[value="normal"]')).toContainText(tr("普通审批 · 逐项确认", "Normal approval · Per action"));
    await expect(page.getByRole("note")).toContainText(tr("逐项在对话中请求批准", "asked one by one in chat"));
    await noHorizontalOverflow(page);
    await shot(page, info, `${tag}-approval-mode`);
    expect(errors).toEqual([]);
  } finally { await context.close(); await fixture.close(); }
});

for (const theme of ["light", "dark"] as const) for (const phone of [false, true]) test(`Antigravity live RunPlanDock, compact composer subagent strip layout, and /agents menu click · ${phone ? "phone" : "desktop"} · ${theme}`, async ({ browser }, info) => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { randomBytes } = await import("node:crypto");
  const os = await import("node:os");
  const path = await import("node:path");
  const { HubServer } = await import("../../src/hub/server.js");
  const { hashSecret } = await import("../../src/hub/auth.js");
  const { attachGateway } = await import("../../src/gateway/service.js");
  const { createCoreServiceRuntime } = await import("../../src/core/runtime.js");

  const root = await mkdtemp(path.join(os.tmpdir(), "agy-live-dock-"));
  const stateDir = path.join(root, "bot");
  await mkdir(stateDir);
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "antigravity", antigravityRuntime: "acp", approvalMode: "normal", locale: "zh" }));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  await hub.profile.update({ name: "example-host", revision: (await hub.profile.read()).revision });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('bot','Antigravity',?,'antigravity')", [hashSecret(secret)]);

  let finishTurn: (() => void) | undefined;
  let emitEvent: ((ev: any) => Promise<void>) | undefined;
  let activeTasks = true;
  const startedAt = Date.now() - 42_000;
  const gateway = await attachGateway({
    stateDir,
    url: hub.instanceUrl.replace("http", "ws") + "/instance",
    secret,
    botId: "bot",
    engine: "antigravity",
    runtime: createCoreServiceRuntime(),
    bridge: {
      supportsSteering: () => true,
      inFlightSendBehavior: async () => "steer",
      steerActiveTurn: async () => true,
      listTasks: async () => ({
        supported: true,
        tasks: activeTasks ? [
          {
            id: "sub_lead", label: "Product Lead", role: "Product Lead", typeName: "research", model: "gemini-3.5-pro",
            kind: "subagent", taskKind: "subagent", mode: "background", status: "running", canStop: false,
            startedAt, updatedAt: Date.now(), progress: "read_file: docs/product-brief.md", owner: "bound", inspectable: true,
          },
          {
            id: "sub_design", label: "Visual Designer", role: "Visual Designer", typeName: "research", model: "gemini-3.5-flash",
            kind: "subagent", taskKind: "subagent", mode: "background", status: "running", canStop: false,
            startedAt: startedAt + 3000, updatedAt: Date.now(), progress: "Drafting color tokens and layout rules", owner: "bound", inspectable: true,
          },
          {
            id: "sub_arch", label: "Tech Architect", role: "Tech Architect", typeName: "research", model: "gemini-3.5-pro",
            kind: "subagent", taskKind: "subagent", mode: "background", status: "running", canStop: false,
            startedAt: startedAt + 5000, updatedAt: Date.now(), progress: "run_command: vitest --run", owner: "bound", inspectable: true,
          },
        ] : [],
      }),
      handleAuthorizedMessage: async (input) => {
        emitEvent = async (ev) => { await input.onEngineEvent?.(ev); };
        await new Promise<void>((resolve) => {
          finishTurn = resolve;
          input.abortSignal?.addEventListener("abort", resolve, { once: true });
        });
        return { text: "全部调研已完成。" };
      },
    },
  });

  const chat = await hub.store.createConversation("owner", ["bot"], "AGY 实时进度与清单", "first");
  const context = await browser.newContext({
    viewport: phone ? { width: 390, height: 844 } : { width: 1360, height: 900 },
    locale: "zh-CN",
    colorScheme: theme,
    serviceWorkers: "block",
    ...(phone ? { isMobile: true, hasTouch: true } : {}),
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  try {
    await page.goto(hub.url);
    await page.evaluate((mode) => { document.documentElement.dataset.theme = mode; }, theme);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    const code = page.getByLabel("配对码", { exact: true });
    await hub.auth.approve(await code.innerText(), "local-owner");
    await code.waitFor({ state: "hidden" });
    await waitForClientOnline(page);
    await selectConversation(page, chat.title);
    await page.evaluate((mode) => { document.documentElement.dataset.theme = mode; }, theme);

    const input = page.getByRole("textbox", { name: "消息", exact: true });
    await input.fill("并行调研产品、视觉、架构与增长");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(() => Boolean(emitEvent)).toBe(true);

    // Emit live update_steps-derived plan with 4 simultaneous in_progress items + completed + skipped + failed + pending.
    await emitEvent!({
      type: "tool_use",
      toolName: "TodoWrite",
      toolUseId: "agy-task-plan:sess",
      toolInput: {
        todos: [
          { content: "明确产品定位与目标用户", status: "completed" },
          { content: "产品功能拆解与竞品对比", status: "in_progress" },
          { content: "视觉主题与排版规范", status: "in_progress" },
          { content: "前后端技术架构设计", status: "in_progress" },
          { content: "冷启动增长与分发方案", status: "in_progress" },
          { content: "[skipped] 历史旧版迁移脚本", status: "completed" },
          { content: "[failed] 外部接口联通性探测", status: "pending" },
          { content: "汇总最终可执行路线图", status: "pending" },
        ],
      },
    });
    // Also stream a long reply + one scoped subagent so we can test scrolling and .has-dock flex branch too.
    await emitEvent!({
      type: "assistant_text",
      text: Array.from({ length: 18 }, (_, i) => `### 第 ${i + 1} 节阶段性进展\n\n正在并行汇总各路子代理的详细分析与证据，确保核心结论和边界条件都经过交叉核对。`).join("\n\n"),
    });
    await emitEvent!({
      type: "scoped",
      scope: { id: "agysub_lead", kind: "subagent", label: "research: Product Lead" },
      origin: "bound",
      detached: true,
      taskId: "sub_lead",
      event: { type: "scope_status", status: "running" },
    });

    // Wait for RunPlanDock, live active subagents strip, and compact send-choice to render together.
    const dock = page.locator(".run-plan-dock");
    const strip = page.locator(".engine-tasks-live-strip");
    const sendChoice = page.locator(".claude-send-choice");
    await expect(dock).toBeVisible();
    await expect(strip).toBeVisible();
    await expect(sendChoice).toBeVisible();

    // 1. RunPlanDock starts collapsed with multi-in_progress summary ("进行中 4 项 · 产品功能拆解与竞品对比") and 2/8 count.
    const dockHeader = dock.locator(".run-plan-dock-header");
    await expect(dockHeader).toHaveAttribute("aria-expanded", "false");
    await expect(dock.locator(".run-plan-subtitle")).toContainText("进行中 4 项");
    await expect(dock.locator(".run-plan-subtitle")).toContainText("产品功能拆解与竞品对比");
    await expect(dock.locator(".run-plan-count")).toHaveText("2/8");

    // 2. Live active subagents strip inside compact composer (.composer-accessories.is-compact) spans full width (NOT crushed into col 1 or below task bar).
    const layoutMetrics = await page.evaluate(() => {
      const composer = document.querySelector(".composer")!.getBoundingClientRect();
      const stripEl = document.querySelector(".engine-tasks-live-strip")!.getBoundingClientRect();
      const barEl = document.querySelector(".conversation-task-bar")!.getBoundingClientRect();
      const choiceEl = document.querySelector(".claude-send-choice")!.getBoundingClientRect();
      const dockEl = document.querySelector(".run-plan-dock")!.getBoundingClientRect();
      return {
        composerWidth: composer.width,
        composerLeft: composer.left,
        dockLeft: dockEl.left,
        stripLeft: stripEl.left,
        bodyLeft: [...document.querySelectorAll(".message.bot .message-body")].at(-1)!.getBoundingClientRect().left,
        bodyWidth: [...document.querySelectorAll(".message.bot .message-body")].at(-1)!.getBoundingClientRect().width,
        stripWidth: stripEl.width,
        dockWidth: dockEl.width,
        dockBottom: dockEl.bottom,
        stripTop: stripEl.top,
        stripBottom: stripEl.bottom,
        barTop: barEl.top,
        choiceTop: choiceEl.top,
      };
    });
    if (phone) {
      expect(Math.abs(layoutMetrics.stripWidth - layoutMetrics.composerWidth)).toBeLessThanOrEqual(4);
      expect(Math.abs(layoutMetrics.dockWidth - layoutMetrics.composerWidth)).toBeLessThanOrEqual(4);
    } else {
      // #821: on desktop the task list and the subagent strip line up with the Bot reply column.
      for (const [left, width] of [[layoutMetrics.dockLeft, layoutMetrics.dockWidth], [layoutMetrics.stripLeft, layoutMetrics.stripWidth]]) {
        expect(Math.abs(left - layoutMetrics.bodyLeft)).toBeLessThanOrEqual(2);
        expect(Math.abs(width - layoutMetrics.bodyWidth)).toBeLessThanOrEqual(2);
      }
    }
    expect(layoutMetrics.dockBottom).toBeLessThanOrEqual(layoutMetrics.stripTop + 1);
    expect(layoutMetrics.stripBottom).toBeLessThanOrEqual(layoutMetrics.barTop + 1);
    expect(layoutMetrics.stripBottom).toBeLessThanOrEqual(layoutMetrics.choiceTop + 1);
    await noHorizontalOverflow(page);

    // Screenshot 1: collapsed RunPlanDock + live subagents strip + compact send-choice.
    await shot(page, info, `live-dock-collapsed-${phone ? "phone" : "desktop"}-${theme}`);

    // 3. Expand RunPlanDock inline right above the composer: verify all 8 steps + failed/skipped badges.
    await dockHeader.click();
    await expect(dockHeader).toHaveAttribute("aria-expanded", "true");
    await expect(dock.locator(".run-plan-item")).toHaveCount(8);
    await expect(dock.locator(".run-plan-item.is-in-progress")).toHaveCount(4);
    await expect(dock.locator(".run-plan-item.is-failed")).toContainText("外部接口联通性探测");
    await expect(dock.locator(".run-plan-item.is-failed .run-plan-badge")).toHaveText("失败");
    await expect(dock.locator(".run-plan-item.is-skipped")).toContainText("历史旧版迁移脚本");
    await expect(dock.locator(".run-plan-item.is-skipped .run-plan-badge")).toHaveText("已跳过");
    await noHorizontalOverflow(page);
    await shot(page, info, `live-dock-expanded-${phone ? "phone" : "desktop"}-${theme}`);

    // Collapse dock back so chat stays compact.
    await dockHeader.click();
    await expect(dockHeader).toHaveAttribute("aria-expanded", "false");

    // 4. Scroll up to verify RunPlanPanel collapsed subtitle ALSO shows "进行中 4 项" AND .has-dock flex branch keeps strip full width!
    await page.locator(".message-scroll").evaluate((el) => { el.scrollTop = 0; });
    const hasDockCount = await page.locator(".conversation-task-bar.has-dock").count();
    if (hasDockCount > 0) {
      const flexMetrics = await page.evaluate(() => {
        const composer = document.querySelector(".composer")!.getBoundingClientRect();
        const stripEl = document.querySelector(".engine-tasks-live-strip")!.getBoundingClientRect();
        const barEl = document.querySelector(".conversation-task-bar.has-dock")!.getBoundingClientRect();
        return { composerWidth: composer.width, stripWidth: stripEl.width, stripBottom: stripEl.bottom, barTop: barEl.top };
      });
      expect(Math.abs(flexMetrics.stripWidth - flexMetrics.composerWidth)).toBeLessThanOrEqual(4);
      expect(flexMetrics.stripBottom).toBeLessThanOrEqual(flexMetrics.barTop + 1);
    }
    const cardHeader = page.locator(".run-plan-card .run-plan-header");
    await expect(cardHeader).toBeVisible();
    await cardHeader.click();
    await expect(cardHeader).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator(".run-plan-card .run-plan-subtitle")).toContainText("进行中 4 项");

    // 5. Clicking /agents in the slash command menu opens the tasks dialog immediately (Bug 6).
    await input.fill("/ag");
    const agentsBtn = page.locator(".command-menu").getByRole("button", { name: /^\/agents\s/ });
    await expect(agentsBtn).toBeVisible();
    await agentsBtn.click();
    const tasksDialog = page.getByRole("dialog", { name: "子代理与后台任务", exact: true });
    await expect(tasksDialog).toBeVisible();
    await expect(input).toHaveValue("");
    await tasksDialog.getByRole("button", { name: "关闭任务列表", exact: true }).click();
    await expect(tasksDialog).toHaveCount(0);

    // 6. Settling the turn auto-hides RunPlanDock so settled chats stay calm.
    activeTasks = false;
    finishTurn?.();
    await expect(page.locator(".native-run-status").first()).toContainText("已完成");
    await expect(dock).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    finishTurn?.();
    await context.close();
    await gateway.disconnect();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Antigravity sequential 0/4 -> 4/4 checklist completion animates every step in RunPlanPanel and RunPlanDock without replaying on expand or settle", async ({ browser }) => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { randomBytes } = await import("node:crypto");
  const os = await import("node:os");
  const path = await import("node:path");
  const { HubServer } = await import("../../src/hub/server.js");
  const { hashSecret } = await import("../../src/hub/auth.js");
  const { attachGateway } = await import("../../src/gateway/service.js");
  const { createCoreServiceRuntime } = await import("../../src/core/runtime.js");

  const root = await mkdtemp(path.join(os.tmpdir(), "agy-seq-plan-"));
  const stateDir = path.join(root, "bot");
  await mkdir(stateDir);
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "antigravity", antigravityRuntime: "acp", approvalMode: "normal", locale: "zh" }));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  await hub.profile.update({ name: "example-host", revision: (await hub.profile.read()).revision });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('bot','Antigravity',?,'antigravity')", [hashSecret(secret)]);

  let finishTurn: (() => void) | undefined;
  let emitEvent: ((ev: any) => Promise<void>) | undefined;
  const gateway = await attachGateway({
    stateDir,
    url: hub.instanceUrl.replace("http", "ws") + "/instance",
    secret,
    botId: "bot",
    engine: "antigravity",
    runtime: createCoreServiceRuntime(),
    bridge: {
      supportsSteering: () => true,
      inFlightSendBehavior: async () => "steer",
      steerActiveTurn: async () => true,
      handleAuthorizedMessage: async (input) => {
        emitEvent = async (ev) => { await input.onEngineEvent?.(ev); };
        await new Promise<void>((resolve) => {
          finishTurn = resolve;
          input.abortSignal?.addEventListener("abort", resolve, { once: true });
        });
        return { text: "四个步骤已全部完成。" };
      },
    },
  });

  const chat = await hub.store.createConversation("owner", ["bot"], "AGY 顺序完成动效", "first");
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: "zh-CN", serviceWorkers: "block" });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const titles = ["创建 step1.txt", "创建 step2.txt", "创建 step3.txt", "创建 step4.txt"];
  const emitStepCount = async (completedCount: number) => {
    await emitEvent!({
      type: "tool_use",
      toolName: "TodoWrite",
      toolUseId: "agy-task-plan:seq",
      toolInput: {
        todos: titles.map((content, idx) => ({
          content,
          status: idx < completedCount ? "completed" : idx === completedCount ? "in_progress" : "pending",
        })),
      },
    });
  };

  try {
    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    const code = page.getByLabel("配对码", { exact: true });
    await hub.auth.approve(await code.innerText(), "local-owner");
    await code.waitFor({ state: "hidden" });
    await waitForClientOnline(page);
    await selectConversation(page, chat.title);

    await page.getByRole("textbox", { name: "消息", exact: true }).fill("按顺序完成 4 个步骤");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(() => Boolean(emitEvent)).toBe(true);

    const card = page.locator(".run-plan-card");
    const dock = page.locator(".run-plan-dock");

    // 0/4 initial state: no item is pulsing completed.
    await emitStepCount(0);
    await expect(card.locator(".run-plan-count")).toHaveText("0/4");
    await expect(card.locator(".run-plan-fill")).toHaveAttribute("style", /width:\s*0%/);
    await expect(card.locator(".run-plan-item.is-just-completed")).toHaveCount(0);
    await expect(dock.locator(".run-plan-count")).toHaveText("0/4");

    // Step 1 -> 1/4: ONLY step 1 gets is-just-completed, then clears cleanly.
    await emitStepCount(1);
    await expect(card.locator(".run-plan-count")).toHaveText("1/4");
    await expect(card.locator(".run-plan-fill")).toHaveAttribute("style", /width:\s*25%/);
    await expect(card.locator(".run-plan-item").nth(0)).toHaveClass(/is-completed/);
    await expect(card.locator(".run-plan-item").nth(0)).toHaveClass(/is-just-completed/);
    await expect(card.locator(".run-plan-item.is-just-completed")).toHaveCount(1);
    await expect(card.locator(".run-plan-item.is-just-completed")).toHaveCount(0, { timeout: 2500 });

    // Step 2 -> 2/4: ONLY step 2 gets is-just-completed (step 1 must NOT replay!).
    await emitStepCount(2);
    await expect(card.locator(".run-plan-count")).toHaveText("2/4");
    await expect(card.locator(".run-plan-fill")).toHaveAttribute("style", /width:\s*50%/);
    await expect(card.locator(".run-plan-item").nth(1)).toHaveClass(/is-just-completed/);
    await expect(card.locator(".run-plan-item").nth(0)).not.toHaveClass(/is-just-completed/);
    await expect(card.locator(".run-plan-item.is-just-completed")).toHaveCount(0, { timeout: 2500 });

    // Expand RunPlanDock mid-run at 2/4: previously completed items 1 & 2 must NOT replay is-just-completed.
    await dock.locator(".run-plan-dock-header").click();
    await expect(dock.locator(".run-plan-item.is-completed")).toHaveCount(2);
    await expect(dock.locator(".run-plan-item.is-just-completed")).toHaveCount(0);

    // Step 3 -> 3/4: BOTH RunPlanPanel and expanded RunPlanDock animate ONLY step 3!
    await emitStepCount(3);
    await expect(card.locator(".run-plan-count")).toHaveText("3/4");
    await expect(dock.locator(".run-plan-count")).toHaveText("3/4");
    await expect(card.locator(".run-plan-fill")).toHaveAttribute("style", /width:\s*75%/);
    await expect(card.locator(".run-plan-item").nth(2)).toHaveClass(/is-just-completed/);
    await expect(dock.locator(".run-plan-item").nth(2)).toHaveClass(/is-just-completed/);
    await expect(dock.locator(".run-plan-item.is-just-completed")).toHaveCount(1);
    await expect(dock.locator(".run-plan-item.is-just-completed")).toHaveCount(0, { timeout: 2500 });

    // Step 4 -> 4/4: BOTH animate ONLY step 4 and turn is-complete at 100%!
    await emitStepCount(4);
    await expect(card.locator(".run-plan-count")).toHaveText("4/4");
    await expect(card).toHaveClass(/is-complete/);
    await expect(dock).toHaveClass(/is-complete/);
    await expect(card.locator(".run-plan-fill")).toHaveAttribute("style", /width:\s*100%/);
    await expect(card.locator(".run-plan-item").nth(3)).toHaveClass(/is-just-completed/);
    await expect(dock.locator(".run-plan-item").nth(3)).toHaveClass(/is-just-completed/);
    await expect(card.locator(".run-plan-item.is-completed")).toHaveCount(4);
    await expect(card.locator(".run-plan-item.is-just-completed")).toHaveCount(0, { timeout: 2500 });

    // Settling collapses card cleanly and hides dock; expanding settled card never replays animations.
    finishTurn?.();
    await expect(page.locator(".native-run-status").first()).toContainText("已完成");
    await expect(dock).toHaveCount(0);
    await expect(card.locator(".run-plan-header")).toHaveAttribute("aria-expanded", "false");
    await card.locator(".run-plan-header").click();
    await expect(card.locator(".run-plan-item.is-completed")).toHaveCount(4);
    await expect(card.locator(".run-plan-item.is-just-completed")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    finishTurn?.();
    await context.close();
    await gateway.disconnect();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
