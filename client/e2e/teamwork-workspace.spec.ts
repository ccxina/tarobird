import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { createServer } from "./fixtures/vite.js";

test.use({ serviceWorkers: "block" });

async function observeNodeChats(page: Page) {
  await page.addInitScript(() => {
    const attempts: unknown[] = [];
    Object.assign(window, { nodeChatAttempts: attempts });
    window.addEventListener("teamwork-node-chat", event => attempts.push((event as CustomEvent).detail));
  });
  return () => page.evaluate(() => (window as unknown as {
    nodeChatAttempts: Array<{ host: string; id: string; title: string; action: string }>;
  }).nodeChatAttempts);
}

async function addLocalAndRemoteBots(page: Page) {
  await page.getByRole("tab", { name: "新建 Bot 会话" }).click();
  for (const bot of ["Codex 架构师", "Claude 构建审阅"]) {
    await page.locator(".teamwork-palette-item").filter({ hasText: bot }).getByRole("button").click();
  }
  await expect(page.locator(".teamwork-node")).toHaveCount(2);
}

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

  test("the assistant creates, revises and saves a canvas independently of the run goal", async ({ page }) => {
    await page.addInitScript(() => {
      const inputs: Array<{ text: string; conversationId: string }> = [];
      Object.assign(window, { assistantInputs: inputs });
      window.addEventListener("teamwork-fixture-saved", e => Object.assign(window, { lastAssistantWorkflow: (e as CustomEvent).detail }));
      window.addEventListener("teamwork-assistant-input", e => inputs.push((e as CustomEvent).detail));
    });
    await page.goto(baseUrl + "?blank=1&assistant=1");
    const panel = page.getByRole("region", { name: "工作流编辑助手" });
    await panel.getByRole("button", { name: "交给", exact: true }).click();
    await page.getByRole("listbox", { name: "交给", exact: true }).getByRole("option").filter({ hasText: "架构方案评审" }).click();
    const goal = page.getByRole("textbox", { name: "Team work 总任务目标" });
    await goal.fill("运行时才交给成员的目标");
    const request = panel.getByRole("textbox");
    await request.fill("请让 Codex 架构师给 Claude 构建审阅派任务，画好把图交回来。");
    const send = panel.getByRole("button", { name: "交给 Bot 修改" });
    const inputs = () => page.evaluate(() => (window as unknown as { assistantInputs: Array<{ text: string; conversationId: string }> }).assistantInputs);
    const answer = (patch: object) => page.evaluate(value => window.dispatchEvent(new CustomEvent("teamwork-assistant-answer", {
      detail: { text: JSON.stringify(value), authorId: "bot_codex" },
    })), patch);
    await send.click();
    await expect.poll(async () => (await inputs()).length).toBe(1);
    const first = (await inputs())[0]!;
    expect(first.conversationId).toBe("conv_arch");
    expect(first.text).not.toContain("运行时才交给成员的目标");
    const roster = JSON.parse(first.text.split("Available matching participants: ")[1]!.split("\n")[0]!) as Array<{ ref: string; bot: string; chat?: string }>;
    const ref = (bot: string) => roster.find(p => p.bot === bot && !p.chat)!.ref;
    await answer({ name: "图片接力", nodes: [
      { id: "assign", participant: ref("Codex 架构师") }, { id: "draw", participant: ref("Claude 构建审阅") },
      { id: "return", participant: ref("Codex 架构师") }],
      edges: [{ id: "out", fromNodeId: "assign", toNodeId: "draw" }, { id: "back", fromNodeId: "draw", toNodeId: "return" }] });
    await expect(page.locator(".teamwork-node")).toHaveCount(3);
    const saved = await page.evaluate(() => (window as unknown as { lastAssistantWorkflow: import("../../src/client-protocol/teamwork.js").TeamworkWorkflow }).lastAssistantWorkflow);
    expect(saved.nodes[0]!.conversationId).toBeTruthy();
    expect(saved.nodes[2]!.conversationId).toBe(saved.nodes[0]!.conversationId);
    expect(saved.latestRun).toBeUndefined();
    expect(saved.draftGoal).toBeUndefined();
    await expect(request).toHaveValue("");
    await expect(goal).toHaveValue("运行时才交给成员的目标");
    await request.fill("每次生成两张。");
    await send.click();
    await expect.poll(async () => (await inputs()).length).toBe(2);
    expect((await inputs())[1]!.text).toContain('"id":"draw"');
    await answer({ nodes: [{ id: "draw", role: "每次生成两张" }] });
    await expect(request).toHaveValue("");
    await expect(goal).toHaveValue("运行时才交给成员的目标");
    await expect(page.locator(".teamwork-node")).toHaveCount(3);
    // Assistant changes leave an unsaved run goal for the owner to save explicitly.
    const save = page.getByRole("button", { name: "保存", exact: true });
    await expect(save).toBeEnabled();
    await save.click();
    await expect(save).toBeDisabled();
    await page.getByTestId("remount").click();
    await expect(goal).toHaveValue("运行时才交给成员的目标");
    await expect(page.getByRole("textbox", { name: "工作流名称" })).toHaveValue("图片接力");
    await expect(page.locator(".teamwork-node")).toHaveCount(3);
    await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0);
  });

  test("finds identically named conversations across hosts and uses the selected host's avatar and delivery route", async ({ page }) => {
    await page.addInitScript(() => {
      window.addEventListener("teamwork-assistant-input", e => Object.assign(window, { editorDelivery: (e as CustomEvent).detail }));
    });
    await page.goto(baseUrl + "?blank=1&assistant=1&crowdedPicker=1");
    const panel = page.getByRole("region", { name: "工作流编辑助手" });
    const trigger = panel.getByRole("button", { name: "交给", exact: true });
    const draft = panel.locator("textarea");
    await draft.fill("为海报安排一次审阅");
    await trigger.click();
    const search = page.getByRole("combobox", { name: "搜索会话、Bot 或主机" });
    const matches = page.getByRole("listbox", { name: "交给", exact: true }).getByRole("option");
    const more = page.getByRole("button", { name: "显示更多" });
    await expect(more).toBeVisible();
    const initialRows = await matches.count();
    expect(initialRows).toBeLessThan(332);
    for (let shown = initialRows; shown < 332; ) {
      await more.click();
      await expect.poll(() => matches.count()).toBeGreaterThan(shown);
      shown = await matches.count();
    }
    await expect(more).toHaveCount(0);
    await search.fill("Build 设计笔记");
    await expect(matches.first().locator("strong")).toHaveText("设计笔记 1");
    await search.fill("海报");
    await expect(matches).toHaveCount(2);
    await expect(matches.locator('[data-avatar="bot:bot_artist"]')).toHaveCount(1);
    await expect(matches.locator('[data-avatar="group:conv_art"] img[src^="blob:"]')).toHaveCount(1);
    await search.fill("没有这个会话");
    await expect(matches).toHaveCount(0);
    await search.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(draft).toHaveValue("为海报安排一次审阅");
    await trigger.click();
    await search.fill("海报 Build 创作");
    await expect(matches).toHaveCount(1);
    await search.press("ArrowDown");
    await search.press("Enter");
    await expect(trigger).toContainText("夏季海报");
    await expect(trigger.locator('[data-avatar="group:conv_art"] img[src^="blob:"]')).toBeVisible();
    await panel.getByRole("button", { name: "交给 Bot 修改" }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { editorDelivery?: unknown }).editorDelivery))
      .toMatchObject({ host: "win", conversationId: "conv_art" });
  });

  test("the recipient search and matching row stay in reach in a phone viewport", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(baseUrl + "?blank=1&assistant=1&crowdedPicker=1");
    const panel = page.getByRole("region", { name: "工作流编辑助手" });
    const trigger = panel.getByRole("button", { name: "交给", exact: true });
    await trigger.click();
    const search = page.getByRole("combobox", { name: "搜索会话、Bot 或主机" });
    await search.fill("Studio 海报");
    const match = page.getByRole("listbox", { name: "交给", exact: true }).getByRole("option");
    await expect(match).toHaveCount(1);
    for (const control of [search, match]) {
      await expect(control).toBeInViewport({ ratio: 0.95 });
      const bounds = await control.boundingBox();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
    }
    await match.click();
    await expect(trigger).toContainText("夏季海报");
    await expect(trigger.locator('[data-avatar="bot:bot_artist"]')).toBeVisible();
  });

  test("an assistant reply cannot overwrite manual edits made while waiting", async ({ page }) => {
    await page.goto(baseUrl + "?blank=1&assistant=1");
    const panel = page.getByRole("region", { name: "工作流编辑助手" });
    await panel.getByRole("button", { name: "交给", exact: true }).click();
    await page.getByRole("listbox", { name: "交给", exact: true }).getByRole("option").filter({ hasText: "架构方案评审" }).click();
    await panel.getByRole("textbox").fill("帮我起个名字");
    await panel.getByRole("button", { name: "交给 Bot 修改" }).click();
    const name = page.getByRole("textbox", { name: "工作流名称" });
    await name.fill("我手动起的名字");
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("teamwork-assistant-answer", {
      detail: { text: '{"name":"迟到的修改"}', authorId: "bot_codex" },
    })));
    await expect(panel.getByText("画布已发生变化，请根据最新画布重新提交要求。")).toBeVisible();
    await expect(name).toHaveValue("我手动起的名字");
    await expect(panel.getByRole("textbox")).toHaveValue("帮我起个名字");
  });

  test("grant reads ignore drag and equivalent host rerenders, but react to authorization inputs and poll", async ({ page }) => {
    await page.clock.install();
    await page.addInitScript(() => {
      const reads: string[] = [];
      Object.assign(window, { teamworkGrantReads: reads });
      window.addEventListener("teamwork-grant-read", event => reads.push((event as CustomEvent<string>).detail));
    });
    await page.goto(`${baseUrl}?seeded=1&srvOffline=1`);
    const checkbox = page.getByRole("region", { name: "跨主机通信权限检查" }).locator('input[type="checkbox"]').first();
    await expect(checkbox).not.toBeChecked();
    await expect(checkbox).toBeVisible();
    const count = () => page.evaluate(() => (window as unknown as { teamworkGrantReads: string[] }).teamworkGrantReads.filter(host => host === "win").length);
    const change = (mode: string) => page.evaluate(detail => window.dispatchEvent(new CustomEvent("teamwork-refresh-fixture", { detail })), mode);
    const node = page.locator(".teamwork-node").first();
    const header = await node.locator(".teamwork-node-head").boundingBox();
    expect(header).not.toBeNull();
    const originalLeft = await node.evaluate(element => element.style.left);
    const baseline = await count();
    await page.mouse.move(header!.x + 30, header!.y + 10);
    await page.mouse.down();
    await page.mouse.move(header!.x + 95, header!.y + 35, { steps: 9 });
    await page.mouse.up();
    await expect.poll(() => node.evaluate(element => element.style.left)).not.toBe(originalLeft);
    await change("rerender");
    expect(await count()).toBe(baseline);

    await node.getByTitle("从画布移除节点（不删除原对话）").click();
    await expect(page.locator(".teamwork-edge-pill")).toHaveCount(2);
    await page.getByRole("button", { name: /撤销/ }).first().click();
    await expect(page.locator(".teamwork-edge-pill")).toHaveCount(4);
    await expect.poll(count).toBe(baseline + 1);

    await change("user");
    await expect.poll(count).toBe(baseline + 2);
    await page.evaluate(() => window.dispatchEvent(new Event("teamwork-hold-grant")));
    await page.clock.fastForward(8100);
    await expect.poll(count).toBe(baseline + 3);
    await change("grant");
    expect(await count()).toBe(baseline + 3);
    await change("connection");
    await expect.poll(count).toBe(baseline + 4);
    await expect(checkbox).toBeChecked();
    await page.evaluate(() => window.dispatchEvent(new Event("teamwork-release-grant")));
    await page.clock.runFor(150);
    await expect(checkbox).toBeChecked();

    // Keep the connection unchanged and resolve an older poll after a newer poll.
    await page.evaluate(() => window.dispatchEvent(new Event("teamwork-hold-grant")));
    await page.clock.fastForward(8100);
    await expect.poll(count).toBe(baseline + 5);
    await change("revoke");
    await page.clock.fastForward(8100);
    await expect.poll(count).toBe(baseline + 6);
    await expect(checkbox).not.toBeChecked();
    await page.evaluate(() => window.dispatchEvent(new Event("teamwork-release-grant")));
    await page.clock.runFor(150);
    await expect(checkbox).not.toBeChecked();
  });

  test("Space activates buttons outside the stage and inside the unsaved changes dialog", async ({ page }) => {
    await page.goto(`${baseUrl}?seeded=1&srvOffline=1`);
    await expect(page.locator(".teamwork-node")).toHaveCount(4);
    const toggle = page.getByRole("button", { name: "收起左侧会话栏" });
    await toggle.focus();
    await page.keyboard.press("Space");
    await expect(page.getByRole("button", { name: "展开左侧会话栏" })).toBeVisible();

    await page.locator(".teamwork-node").first().getByTitle("从画布移除节点（不删除原对话）").click();
    const back = page.getByRole("button", { name: "返回聊天" });
    await back.focus();
    await page.keyboard.press("Space");
    const dialog = page.getByRole("dialog", { name: "有未保存的工作流修改" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "继续编辑" }).focus();
    await page.keyboard.press("Space");
    await expect(dialog).toBeHidden();
  });

  test("keyboard selects and inspects nodes, connects them, and deletes only within the stage", async ({ page }) => {
    await page.goto(`${baseUrl}?seeded=1&srvOffline=1&keyboard=1`);
    const nodes = page.locator(".teamwork-node");
    await expect(nodes).toHaveCount(4);
    const source = nodes.last();
    await source.focus();
    await expect(source).toBeFocused();
    await page.keyboard.press("Enter");
    const inspector = page.getByRole("region", { name: "节点职责设置" });
    await expect(inspector).toBeVisible();
    const port = source.getByRole("button", { name: "从此节点开始连线" });
    for (let key = 0; key < 3; key++) await page.keyboard.press("Tab");
    await expect(port).toBeFocused();
    await page.keyboard.press("Space");
    await expect(port).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await expect(port).toHaveAttribute("aria-pressed", "false");
    await page.keyboard.press("Enter");
    await expect(port).toHaveAttribute("aria-pressed", "true");
    await nodes.first().focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".teamwork-edge-pill")).toHaveCount(5);

    await source.focus();
    await page.keyboard.press("Enter");
    await page.getByTestId("outside-canvas").focus();
    await page.keyboard.press("Delete");
    await expect(nodes).toHaveCount(4);
    await source.focus();
    await page.keyboard.press("Delete");
    await expect(nodes).toHaveCount(3);
  });

  test("shortcut recording lets Tab and Shift+Tab leave and sends typing to the newly focused input", async ({ page }) => {
    await page.goto(`${baseUrl}?shortcuts=1`);
    const row = page.locator("[data-shortcut-id='show_app']");
    const search = page.getByRole("searchbox", { name: "搜索快捷键" });
    for (const key of ["Tab", "Shift+Tab"]) {
      const change = row.getByRole("button", { name: "修改", exact: true });
      await change.focus();
      await page.keyboard.press("Enter");
      const cancel = row.getByRole("button", { name: "取消", exact: true });
      await expect(cancel).toBeFocused();
      await page.keyboard.press(key);
      await expect(cancel).toHaveCount(0);
      await expect(change).not.toBeFocused();
      await expect(page.locator(".shortcuts-settings [role='alert']")).toHaveCount(0);
    }
    await row.getByRole("button", { name: "修改", exact: true }).click();
    await search.focus();
    await page.keyboard.type("window");
    await expect(search).toHaveValue("window");
  });

  test("a new draft, once saved, is what Team work reopens after it is mounted again", async ({ page }) => {
    await page.goto(`${baseUrl}?blank=1`);
    const name = page.getByRole("textbox", { name: "工作流名称" });
    await expect(name).toHaveValue("新建 Team work");
    await name.fill("周报流程");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.getByText("Team work 工作流已保存", { exact: true })).toBeVisible();
    // Mounting again (as when the Host goes away and comes back) opens the saved workflow, not another blank draft.
    await page.getByTestId("remount").click();
    await expect(name).toHaveValue("周报流程");
    await expect(page.getByRole("dialog", { name: "有未保存的工作流修改" })).toHaveCount(0);
  });

  for (const nameFirst of [false, true]) {
    test(`uses the saved workflow name for local and remote node chats (name ${nameFirst ? "before" : "after"} adding)`, async ({ page }) => {
      const attempts = await observeNodeChats(page);
      await page.goto(`${baseUrl}?blank=1&nodeChats=normal`);
      const name = page.getByRole("textbox", { name: "工作流名称" });
      const workflowName = "Release review";
      if (nameFirst) await name.fill(workflowName);
      await addLocalAndRemoteBots(page);
      expect(await attempts()).toEqual([]);
      if (!nameFirst) await name.fill(workflowName);

      await page.locator(".teamwork-node").first().press("Enter");
      const downstream = page.getByLabel("快速连线到另一个节点");
      await downstream.selectOption({ index: 1 });
      await page.getByRole("tab", { name: "已有会话" }).click();
      await page.locator(".teamwork-palette-item").filter({ hasText: "发布说明汇总" }).getByRole("button").click();
      await page.getByRole("button", { name: "保存", exact: true }).click();
      await expect(page.getByText("Team work 工作流已保存", { exact: true })).toBeVisible();
      expect(await attempts()).toEqual([]);
      await page.getByTestId("remount").click();
      await expect(name).toHaveValue(workflowName);
      await page.getByLabel("Team work 总任务目标").fill("Review the release");
      await page.getByRole("button", { name: "开始执行" }).click();
      await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(3);
      expect((await attempts()).map(({ host, title }) => ({ host, title }))).toEqual([
        { host: "mac", title: "Release review · Codex 架构师" },
        { host: "win", title: "Release review · Claude 构建审阅" },
      ]);
      await page.getByTestId("remount").click();
      await expect(page.locator(".teamwork-node").getByText("Release review · Claude 构建审阅", { exact: true })).toBeVisible();
      await expect(page.locator(".teamwork-node").getByText("发布说明汇总", { exact: true })).toBeVisible();
      if (!nameFirst) {
        await name.fill("Renamed release review");
        await page.getByLabel("Team work 总任务目标").fill("Review the follow-up");
        await page.getByRole("button", { name: "开始执行" }).click();
        await expect(page.getByText("Team work 工作流已保存", { exact: true })).toBeVisible();
        await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(3);
        await expect(page.locator(".teamwork-node").getByText("Release review · Claude 构建审阅", { exact: true })).toBeVisible();
        expect(await attempts()).toHaveLength(2);
      }
    });
  }

  test("discarding a draft with local and remote Bot nodes leaves no node conversations", async ({ page }) => {
    const attempts = await observeNodeChats(page);
    await page.goto(`${baseUrl}?blank=1&nodeChats=normal`);
    await addLocalAndRemoteBots(page);
    await page.getByRole("button", { name: "返回聊天" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "放弃修改" }).click();
    await expect(page.getByTestId("closed-state")).toBeVisible();
    expect(await attempts()).toEqual([]);
  });

  test("retries a remote node allocation after the Host stored its chat but the response was lost", async ({ page }) => {
    const attempts = await observeNodeChats(page);
    await page.goto(`${baseUrl}?blank=1&nodeChats=retry`);
    await addLocalAndRemoteBots(page);
    await page.getByRole("textbox", { name: "工作流名称" }).fill("Retry review");
    await page.getByLabel("Team work 总任务目标").fill("Review the changes");
    const run = page.getByRole("button", { name: "开始执行" });
    await run.click();
    const nodes = page.locator(".teamwork-node");
    await expect(nodes.filter({ hasText: "Claude 构建审阅" })).toHaveClass(/is-failed/);
    await expect(run).toBeEnabled();
    await run.click();
    await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2);
    const all = await attempts();
    expect(all.filter(attempt => attempt.host === "mac")).toHaveLength(1);
    const remote = all.filter(attempt => attempt.host === "win");
    expect(remote).toHaveLength(2);
    expect(remote[1]).toEqual(remote[0]);
    expect(remote[0]?.title).toBe("Retry review · Claude 构建审阅");
  });

  test("recovers an archived allocation and reuses its replacement after another lost reply", async ({ page }) => {
    const attempts = await observeNodeChats(page);
    const remote = async () => (await attempts()).filter(attempt => attempt.host === "win");
    await page.goto(`${baseUrl}?blank=1&nodeChats=archive-retry`);
    await addLocalAndRemoteBots(page);
    await page.getByRole("textbox", { name: "工作流名称" }).fill("Archive review");
    await page.getByLabel("Team work 总任务目标").fill("Review the changes");
    const run = page.getByRole("button", { name: "开始执行" });
    const remoteNode = page.locator(".teamwork-node").filter({ hasText: "Claude 构建审阅" });
    await run.click();
    await expect(remoteNode).toHaveClass(/is-failed/);
    const [archived] = await remote();
    await page.evaluate(id => window.dispatchEvent(new CustomEvent("teamwork-archive-node-chat", { detail: id })), archived!.id);
    await run.click();
    await expect.poll(async () => (await remote()).length).toBe(3);
    await expect(remoteNode).toHaveClass(/is-failed/);
    const [, replay, replacement] = await remote();
    expect(replay).toEqual(archived);
    expect(replacement?.id).not.toBe(archived!.id);
    expect(replacement?.action).not.toBe(archived!.action);

    await run.click();
    await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2);
    expect(await remote()).toEqual([archived, replay, replacement, replay, replacement]);
    await page.getByTestId("remount").click();
    await expect(remoteNode.getByText("Archive review · Claude 构建审阅", { exact: true })).toBeVisible();
    await page.getByLabel("Team work 总任务目标").fill("Run once more");
    await run.click();
    await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2);
    expect(await remote()).toHaveLength(5);
  });

  test("keeps a manually linked chat when its owner archives it", async ({ page }) => {
    const attempts = await observeNodeChats(page);
    await page.goto(`${baseUrl}?blank=1&nodeChats=manual-archive`);
    await page.getByRole("tab", { name: "已有会话" }).click();
    await page.locator(".teamwork-palette-item").filter({ hasText: "发布说明汇总" }).getByRole("button").click();
    await page.getByRole("textbox", { name: "工作流名称" }).fill("Manual link");
    await page.getByLabel("Team work 总任务目标").fill("Keep the link");
    const run = page.getByRole("button", { name: "开始执行" });
    await run.click();
    const node = page.locator(".teamwork-node");
    await expect(node).toHaveClass(/is-completed/);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("teamwork-archive-node-chat", { detail: "conv_sum" })));
    await run.click();
    await expect(node).toHaveClass(/is-failed/);
    await expect(node.getByText("发布说明汇总", { exact: true })).toBeVisible();
    expect(await attempts()).toEqual([]);
  });

  test("legacy Hub quota errors keep the unsaved draft and report unpersisted run history", async ({ page }) => {
    await page.goto(`${baseUrl}?watchRun=1&legacyStorage=1`);
    const name = page.getByRole("textbox", { name: "工作流名称" });
    const original = "动态全链路仿真流";
    await expect(name).toHaveValue(original);
    const fillStorage = () => page.evaluate(() => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("tarobird:teamwork:")) throw new DOMException("Fixture storage is full", "QuotaExceededError");
        return setItem.call(this, key, value);
      };
    });
    await fillStorage();
    await name.fill("Quota rejected fixture edit");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("无法写入 Team work 本地存储");
    await expect(page.getByText("Team work 工作流已保存", { exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: "返回聊天" }).click();
    const dialog = page.getByRole("dialog", { name: "有未保存的工作流修改" });
    await dialog.getByRole("button", { name: "保存并离开" }).click();
    await expect(dialog.getByRole("alert")).toContainText("无法写入 Team work 本地存储");
    await dialog.getByRole("button", { name: "放弃修改" }).click();
    await expect(page.getByTestId("closed-state")).toBeVisible();
    await page.reload();
    await expect(name).toHaveValue(original);

    await fillStorage();
    await page.getByRole("button", { name: "启动监听流" }).click();
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible();
    await expect(page.getByRole("alert")).toContainText("本次 Team work 运行记录未能保存到本地存储");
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

    // 5. Add a Bot node from the left palette and test Undo/Redo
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

  test("the cross-host permission bar is green once every direction is allowed and amber while one is missing", async ({ page }) => {
    await page.goto(`${baseUrl}?seeded=1&liveRun=1`);
    const permBar = page.getByRole("region", { name: "跨主机通信权限检查" });
    const tone = () => permBar.evaluate(bar => {
      const greener = (color: string) => { const [r, g] = color.match(/[\d.]+/g)!.map(Number); return g! > r!; };
      return {
        background: greener(getComputedStyle(bar).backgroundColor) ? "green" : "amber",
        title: greener(getComputedStyle(bar.querySelector(".teamwork-perm-title")!).color) ? "green" : "amber",
      };
    });
    await expect(permBar).toContainText("跨主机通信权限已全部就绪");
    expect(await tone()).toEqual({ background: "green", title: "green" });

    const direction = permBar.getByRole("checkbox", { name: "Studio Mac · Codex 架构师 → Build PC · Claude 构建审阅" });
    await direction.uncheck();
    await expect(permBar).toContainText("尚未开启通信");
    expect(await tone()).toEqual({ background: "amber", title: "amber" });

    await direction.check();
    await expect(permBar).toContainText("跨主机通信权限已全部就绪");
    expect(await tone()).toEqual({ background: "green", title: "green" });
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    expect(await tone()).toEqual({ background: "green", title: "green" });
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

  test("shows the scoped Host cancellation receipt after Stop", async ({ page }) => {
    await page.goto(`${baseUrl}?liveRun=1&stopReceipt=1`);
    await expect(page.locator(".teamwork-node")).toHaveCount(2);
    await page.getByLabel("Team work 总任务目标").fill("Held foreground fixture");
    await page.getByLabel("Team work 总任务目标").press("Enter");
    const stop = page.getByRole("button", { name: "停止", exact: true });
    await expect(page.locator("html")).toHaveAttribute("data-scoped-dispatch", /^twr_/);
    await stop.press("Enter");
    await expect(page.getByRole("status").filter({ hasText: "已取消 2" })).toHaveText(
      /已取消 2 · 等待确认 1 · 不支持 1 · 无法归属 1 · 已结束 0/,
    );
    await expect(page.getByRole("button", { name: "检查任务取消结果" })).toBeVisible();
    await expect(stop).toHaveCount(0);
  });

  test("stops a Claude node on an old Host whose run journal is missing and hands nothing downstream", async ({ page }) => {
    await page.addInitScript(() => {
      window.addEventListener("teamwork-fixture-send", event => {
        const sends = JSON.parse(document.documentElement.dataset.fixtureSends ?? "[]") as string[];
        sends.push((event as CustomEvent<string>).detail);
        document.documentElement.dataset.fixtureSends = JSON.stringify(sends);
      });
    });
    // The reviewer asks for changes: with a confirmed result the return edge would hand work back to the architect.
    await page.goto(`${baseUrl}?liveRun=1&reviewVerdict=changes&runJournal=missing`);
    await expect(page.locator(".teamwork-node")).toHaveCount(2);
    await page.getByLabel("Team work 总任务目标").fill("Old Host without a run journal");
    await page.getByRole("button", { name: "开始执行" }).click();
    await expect(page.locator(".teamwork-node.is-failed")).toHaveCount(1, { timeout: 10_000 });
    await expect(page.locator(".teamwork-node.is-failed")).toContainText("Claude 构建审阅");
    await expect(page.getByRole("button", { name: "开始执行" })).toBeVisible();
    await page.getByRole("button", { name: /运行与假设/ }).click();
    const drawer = page.getByRole("complementary", { name: "运行状态与自动假设审阅" });
    await expect(drawer.getByText(/未确认后台任务的最终结果/).first()).toBeVisible();
    await expect(drawer.getByText(/Windows 构建有 2 项测试失败/)).toHaveCount(0);
    // The return edge is the Claude node's only downstream: no second turn reaches the architect.
    expect(JSON.parse(await page.locator("html").getAttribute("data-fixture-sends") ?? "[]")).toEqual(["conv_arch", "conv_build"]);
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

  test("uses current authorized conversation titles without allocating or renaming chats", async ({ page }) => {
    await page.addInitScript(() => {
      const dispatches: string[] = [];
      const chatMutations: string[] = [];
      Object.assign(window, { titleFixture: { dispatches, chatMutations } });
      window.addEventListener("teamwork-title-dispatch", event => dispatches.push((event as CustomEvent<string>).detail));
      window.addEventListener("teamwork-title-allocation", () => chatMutations.push("allocate"));
      window.addEventListener("teamwork-title-rename", () => chatMutations.push("rename"));
    });
    await page.goto(`${baseUrl}?seeded=1&boundTitles=1`);
    const local = page.locator('[data-node-id="node_mac_arch"]');
    const remote = page.locator('[data-node-id="node_win_build"]');
    const title = (node: typeof local) => node.locator(".teamwork-node-copy strong");
    const run = async () => {
      await page.getByLabel("Team work 总任务目标").fill("Check existing chats");
      await page.getByRole("button", { name: "开始执行" }).click();
      await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2);
    };
    const directoryUpdate = (hostId: string, conversationId: string, title: string, options = {}) =>
      page.evaluate(detail => window.dispatchEvent(new CustomEvent("teamwork-bound-title-fixture", { detail })),
        { hostId, conversationId, title, ...options });

    await expect(title(local)).toHaveText("架构方案评审");
    await expect(title(remote)).toHaveText("Windows 编译测试");
    await run();
    await local.getByRole("button", { name: "对话", exact: true }).click();
    await expect(page.getByTestId("opened-conv")).toHaveText("host_mac:conv_arch");

    await directoryUpdate("host_mac", "conv_arch", "Owner's renamed chat");
    await page.getByTestId("return-to-teamwork").click();
    await expect(title(local)).toHaveText("Owner's renamed chat");
    await expect(local).toHaveAttribute("aria-label", "Owner's renamed chat");

    await directoryUpdate("host_win", "conv_build", "Remote title outside scope", { blocked: true });
    await expect(title(remote)).toHaveText("Windows 编译测试");
    await directoryUpdate("host_win", "conv_build", "Hidden remote title", { hidden: true });
    await expect(title(remote)).toHaveText("Windows 编译测试");
    await directoryUpdate("host_win", "conv_build", "Shared remote title", { offline: true });
    await expect(title(remote)).toHaveText("Shared remote title");
    await directoryUpdate("host_win", "conv_build", "Shared remote title", { offline: true, missingDirectory: true });
    await expect(title(remote)).toHaveText("Windows 编译测试");
    await directoryUpdate("host_win", "conv_build", "Shared remote title");

    await page.getByTestId("remount").click();
    await expect(title(local)).toHaveText("Owner's renamed chat");
    await expect(title(remote)).toHaveText("Shared remote title");
    await page.getByRole("textbox", { name: "工作流名称" }).fill("Updated fixture workflow");
    await run();
    await expect(title(local)).toHaveText("Owner's renamed chat");

    const readDispatches = () => page.evaluate(() => {
      const { dispatches, chatMutations } = (window as unknown as {
        titleFixture: { dispatches: string[]; chatMutations: string[] };
      }).titleFixture;
      return { dispatches: [...dispatches].sort(), chatMutations };
    });
    await expect.poll(readDispatches).toEqual({
      dispatches: ["conv_arch", "conv_arch", "conv_build", "conv_build"], chatMutations: [],
    });
  });
});
