import { expect, test } from "@playwright/test";
import path from "node:path";
import { createServer } from "./fixtures/vite.js";

test.use({ serviceWorkers: "block" });

test.describe("Team work in-place node Agent replacement (Scheme A)", () => {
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

  test("opens the notified node and continues an unsent disconnected step only once", async ({ page }) => {
    await page.addInitScript(() => {
      window.addEventListener("teamwork-fixture-send", event => {
        document.body.dataset.dispatched = (document.body.dataset.dispatched ?? "") + (event as CustomEvent<string>).detail;
      });
    });
    const node = page.locator('.teamwork-node[data-node-id="node_win_build"]');
    await page.goto(`${baseUrl}?disconnect=unsent&focusNotice=1`);
    await expect(node).toBeFocused();
    await expect(page.locator(".teamwork-inspector")).toHaveCount(0);
    await node.locator(".teamwork-node-status").hover({ trial: true });
    await expect(node.locator(".teamwork-node-status")).toHaveText("可继续");
    const resume = node.getByRole("button", { name: "继续", exact: true });
    await expect(resume).toBeVisible();
    await expect(page.locator(".teamwork-node-continue")).toHaveCount(1);
    await resume.click();
    await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2);
    await expect(page.locator("body")).toHaveAttribute("data-dispatched", "conv_build");
    await expect(resume).toHaveCount(0);
    await page.goto(`${baseUrl}?disconnect=sent`);
    await expect(node.locator(".teamwork-node-status")).toHaveText("结果待确认");
    await expect(node.getByRole("button", { name: /继续|重试/ })).toHaveCount(0);
    await page.goto(`${baseUrl}?disconnect=old-host`);
    await expect(node).toBeVisible();
    await expect(resume).toHaveCount(0);
  });

  test("clicks node avatar/name to swap to cross-host Bot & existing conversation, keeps role and edges, and supports Undo", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));

    await page.goto(`${baseUrl}?seeded=1&idle=1&srvOffline=1`);
    await expect(page.locator(".teamwork-node")).toHaveCount(4);
    await expect(page.locator(".teamwork-edge-pill")).toHaveCount(4);

    const saveBtn = page.getByRole("button", { name: "保存", exact: true });
    await expect(saveBtn).toBeDisabled();

    const node = page.locator('.teamwork-node[data-node-id="node_mac_arch"]');
    const identity = node.locator(".teamwork-node-identity");
    await expect(identity).toBeEnabled();
    await expect(identity.locator(".teamwork-node-copy strong")).toHaveText("架构方案评审");
    await expect(node.locator(".teamwork-node-role")).toHaveText("输出改动清单与验收标准");

    // Hovering reveals the subtle Replace cue.
    await identity.hover();
    await expect(identity.locator(".teamwork-node-replace-cue")).toBeVisible();

    // Clicking the identity area opens the node-anchored popover inside viewport bounds.
    await identity.click();
    const dialog = page.getByRole("dialog", { name: "替换节点 Agent" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toBeInViewport({ ratio: 0.98 });
    const box = (await dialog.boundingBox())!;
    const vp = page.viewportSize()!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
    expect(box.y + box.height).toBeLessThanOrEqual(vp.height);

    // Offline Host (Cloud Server) is shown consistently with the left palette (marked 离线 with grey dot);
    // current conversation is marked 当前.
    const offlineGroup = dialog.locator('[role="group"][data-host-online="false"]');
    await expect(offlineGroup).toHaveCount(1);
    await expect(offlineGroup).toContainText("Cloud Server");
    await expect(offlineGroup).toContainText("离线");
    await expect(offlineGroup.locator(".teamwork-host-dot.is-online")).toHaveCount(0);
    await expect(offlineGroup.getByRole("option")).toContainText("性能指标回归");

    const currentOpt = dialog.locator('[role="option"][data-current="true"]');
    await expect(currentOpt).toHaveCount(1);
    await expect(currentOpt).toContainText("架构方案评审");
    await expect(currentOpt).toContainText("当前");

    // Clicking the already-current agent is a no-op (closes cleanly, stays clean/saved).
    await currentOpt.click();
    await expect(dialog).toBeHidden();
    await expect(saveBtn).toBeDisabled();

    // Escape closes without changes.
    await identity.click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(identity).toBeFocused();
    await expect(saveBtn).toBeDisabled();

    // Outside click closes without changes.
    await identity.click();
    await expect(dialog).toBeVisible();
    await page.locator(".teamwork-topbar").click({ position: { x: 10, y: 10 } });
    await expect(dialog).toBeHidden();

    // Swap Conversation -> Cross-Host Bot (Build PC / Claude 构建审阅).
    await identity.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("tab", { name: /新建 Bot 对话/ }).click();
    const search = dialog.getByRole("combobox", { name: "搜索全网 Bot、会话或主机…" });
    await search.fill("Build Claude");
    const botOption = dialog.getByRole("option").filter({ hasText: "Claude 构建审阅" });
    await expect(botOption).toHaveCount(1);
    await botOption.click();
    await expect(dialog).toBeHidden();

    // Verify card updated in place: new host, new bot, fresh Bot mode (conversationId cleared -> no 对话 button).
    await expect(node.locator(".teamwork-node-host")).toContainText("Build PC");
    await expect(identity.locator(".teamwork-node-copy strong")).toHaveText("Claude 构建审阅");
    await expect(identity.locator(".teamwork-node-copy small")).toContainText("新建对话");
    await expect(node.getByRole("button", { name: "对话", exact: true })).toHaveCount(0);

    // Role and all 4 edges with task prompts remain completely intact!
    await expect(node.locator(".teamwork-node-role")).toHaveText("输出改动清单与验收标准");
    await expect(page.locator(".teamwork-edge-pill")).toHaveCount(4);
    await expect(page.locator(".teamwork-edge-pill").filter({ hasText: "按架构清单跑完 Windows 构建和回归测试" })).toHaveCount(1);
    await expect(page.locator(".teamwork-edge-pill").filter({ hasText: "汇总构建测试结果" })).toHaveCount(1);
    // Even the edge to the offline Cloud Server node keeps its task prompt intact in the edge inspector.
    await page.locator(".teamwork-edge-pill").filter({ hasText: "连接已断开" }).first().click();
    await expect(page.getByRole("region", { name: "连线任务安排" }).locator("textarea")).toHaveValue("分析最新基准延迟与吞吐变化");
    await expect(saveBtn).toBeEnabled();

    // Swap Bot -> Existing conversation (Studio Mac / 发布说明汇总).
    await identity.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("tab", { name: /已有会话/ }).click();
    await dialog.getByRole("combobox", { name: "搜索全网 Bot、会话或主机…" }).fill("发布说明");
    const chatOption = dialog.getByRole("option").filter({ hasText: "发布说明汇总" });
    await expect(chatOption).toHaveCount(1);
    await chatOption.click();
    await expect(dialog).toBeHidden();

    await expect(node.locator(".teamwork-node-host")).toContainText("Studio Mac");
    await expect(identity.locator(".teamwork-node-copy strong")).toHaveText("发布说明汇总");
    await expect(identity.locator(".teamwork-node-copy small")).toContainText("Kimi 总结员");
    await expect(identity.locator(".teamwork-node-copy small")).toContainText("已有会话");
    await expect(node.getByRole("button", { name: "对话", exact: true })).toHaveCount(1);
    await expect(node.locator(".teamwork-node-role")).toHaveText("输出改动清单与验收标准");
    await expect(page.locator(".teamwork-edge-pill")).toHaveCount(4);

    // Keyboard Undo immediately after swapping restores previous agent (Build PC / Claude 构建审阅).
    const undoShortcut = process.platform === "darwin" ? "Meta+z" : "Control+z";
    await page.keyboard.press(undoShortcut);
    await expect(identity.locator(".teamwork-node-copy strong")).toHaveText("Claude 构建审阅");
    await expect(node.locator(".teamwork-node-host")).toContainText("Build PC");

    // Second Undo restores original agent (Studio Mac / 架构方案评审).
    await page.keyboard.press(undoShortcut);
    await expect(identity.locator(".teamwork-node-copy strong")).toHaveText("架构方案评审");
    await expect(node.locator(".teamwork-node-host")).toContainText("Studio Mac");
    await expect(page.locator(".teamwork-edge-pill")).toHaveCount(4);

    expect(errors).toEqual([]);
  });

  test("dragging a node starting from its avatar/name moves the card without opening the replacement picker", async ({ page }) => {
    await page.goto(`${baseUrl}?seeded=1&idle=1&srvOffline=1`);
    const node = page.locator('.teamwork-node[data-node-id="node_mac_arch"]');
    const identity = node.locator(".teamwork-node-identity");
    const box = (await identity.boundingBox())!;
    const initialLeft = await node.evaluate(el => el.style.left);

    // Drag directly from the identity button well past the 4px threshold.
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 30, { steps: 8 });
    await page.mouse.up();

    await expect.poll(() => node.evaluate(el => el.style.left)).not.toBe(initialLeft);
    await expect(page.getByRole("dialog", { name: "替换节点 Agent" })).toHaveCount(0);

    // A subsequent intentional click opens the picker cleanly.
    await identity.click();
    await expect(page.getByRole("dialog", { name: "替换节点 Agent" })).toBeVisible();
  });

  test("disables replacement while a run is active and auto-closes when a run starts", async ({ page }) => {
    // Seeded fixture has an active running run.
    await page.goto(`${baseUrl}?seeded=1&srvOffline=1`);
    const runningIdentity = page.locator('.teamwork-node[data-node-id="node_mac_arch"] .teamwork-node-identity');
    await expect(runningIdentity).toBeDisabled();
    await expect(runningIdentity.locator(".teamwork-node-replace-cue")).toHaveCount(0);
    await page.locator('.teamwork-node[data-node-id="node_mac_arch"]').click({ force: true });
    await expect(page.getByRole("dialog", { name: "替换节点 Agent" })).toHaveCount(0);

    // Live fixture starts idle -> transitions to running -> transitions to stopped.
    await page.goto(`${baseUrl}?liveRun=1&stopReceipt=1`);
    const liveIdentity = page.locator('.teamwork-node[data-node-id="node_mac_arch"] .teamwork-node-identity');
    await expect(liveIdentity).toBeEnabled();
    await liveIdentity.click();
    await expect(page.getByRole("dialog", { name: "替换节点 Agent" })).toBeVisible();

    // Start run -> picker closes & identity becomes disabled.
    await page.getByLabel("Team work 总任务目标").fill("Verify running disables swap");
    await page.getByRole("button", { name: "开始执行" }).click();
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible();
    await expect(page.getByRole("dialog", { name: "替换节点 Agent" })).toHaveCount(0);
    await expect(liveIdentity).toBeDisabled();

    // Stop run -> identity becomes enabled again.
    await page.getByRole("button", { name: "停止", exact: true }).click();
    await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0);
    await expect(liveIdentity).toBeEnabled();
  });

  test("opens a clean bottom sheet on a 390px phone viewport and swaps in place", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${baseUrl}?seeded=1&idle=1&srvOffline=1`);
    await expect(page.getByRole("button", { name: "展开左侧会话栏", exact: true })).toBeVisible();

    const node = page.locator('.teamwork-node[data-node-id="node_mac_arch"]');
    const identity = node.locator(".teamwork-node-identity");
    await identity.click();

    const dialog = page.getByRole("dialog", { name: "替换节点 Agent" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveClass(/is-sheet/);
    await expect(page.locator(".teamwork-replace-backdrop")).toBeVisible();

    await expect.poll(async () => {
      const box = await dialog.boundingBox();
      return box ? { x: box.x, right: box.x + box.width, bottom: box.y + box.height } : null;
    }).toMatchObject({ x: expect.any(Number), right: expect.any(Number), bottom: expect.any(Number) });
    await expect.poll(async () => (await dialog.boundingBox())!.y + (await dialog.boundingBox())!.height).toBeLessThanOrEqual(844);
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.y + box.height).toBeLessThanOrEqual(844);

    await dialog.getByRole("tab", { name: /新建 Bot 对话/ }).click();
    await dialog.getByRole("option").filter({ hasText: "Kimi 总结员" }).click();
    await expect(dialog).toBeHidden();
    await expect(identity.locator(".teamwork-node-copy strong")).toHaveText("Kimi 总结员");
    await expect(page.locator(".teamwork-edge-pill")).toHaveCount(4);
  });

  test("dispatches the next run to the replaced Bot and existing conversation, allocating a fresh chat for the new Bot", async ({ page }) => {
    await page.addInitScript(() => {
      const nodeChats: Array<{ host: string; id: string; title: string; action: string }> = [];
      const sends: string[] = [];
      Object.assign(window, { replaceRunNodeChats: nodeChats, replaceRunSends: sends, replaceRunSaved: undefined });
      window.addEventListener("teamwork-node-chat", event => nodeChats.push((event as CustomEvent).detail));
      window.addEventListener("teamwork-fixture-send", event => sends.push((event as CustomEvent<string>).detail));
      window.addEventListener("teamwork-fixture-saved", event => {
        Object.assign(window, { replaceRunSaved: (event as CustomEvent).detail });
      });
    });

    await page.goto(`${baseUrl}?liveRun=1&nodeChats=normal`);
    const archNode = page.locator('.teamwork-node[data-node-id="node_mac_arch"]');
    const buildNode = page.locator('.teamwork-node[data-node-id="node_win_build"]');
    await expect(archNode).toBeVisible();
    await expect(buildNode).toBeVisible();

    const dialog = page.getByRole("dialog", { name: "替换节点 Agent" });

    // 1. Replace node_mac_arch (conv_arch / Codex) -> fresh Bot (Studio Mac / Kimi 总结员).
    await archNode.locator(".teamwork-node-identity").click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("tab", { name: /新建 Bot 对话/ }).click();
    await dialog.getByRole("option").filter({ hasText: "Kimi 总结员" }).click();
    await expect(dialog).toBeHidden();
    await expect(archNode.locator(".teamwork-node-copy strong")).toHaveText("Kimi 总结员");

    // 2. Replace node_win_build (conv_build / Build PC Claude) -> existing conversation (Studio Mac / 发布说明汇总).
    await buildNode.locator(".teamwork-node-identity").click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("tab", { name: /已有会话/ }).click();
    await dialog.getByRole("option").filter({ hasText: "发布说明汇总" }).click();
    await expect(dialog).toBeHidden();
    await expect(buildNode.locator(".teamwork-node-copy strong")).toHaveText("发布说明汇总");

    // Start run -> allocates fresh chat for Kimi Bot, dispatches to new chat & conv_sum, never to replaced conv_arch / conv_build.
    await page.getByLabel("Team work 总任务目标").fill("验证替换节点后派发给新 Agent");
    await page.getByRole("button", { name: "开始执行" }).click();
    await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2);

    const firstRun = await page.evaluate(() => ({
      nodeChats: (window as unknown as { replaceRunNodeChats: Array<{ host: string; id: string; title: string }> }).replaceRunNodeChats,
      sends: (window as unknown as { replaceRunSends: string[] }).replaceRunSends,
      saved: (window as unknown as { replaceRunSaved?: { nodes: Array<{ id: string; kind: string; hostId: string; botId: string; conversationId?: string }> } }).replaceRunSaved,
    }));

    expect(firstRun.nodeChats).toHaveLength(1);
    expect(firstRun.nodeChats[0]).toMatchObject({
      host: "mac",
      id: "conv_new_mac_1",
      title: "动态全链路仿真流 · Kimi 总结员",
    });
    expect(firstRun.sends).toContain("conv_new_mac_1");
    expect(firstRun.sends).toContain("conv_sum");
    expect(firstRun.sends).not.toContain("conv_arch");
    expect(firstRun.sends).not.toContain("conv_build");
    expect(firstRun.saved?.nodes.find(n => n.id === "node_mac_arch")).toMatchObject({
      kind: "bot",
      hostId: "host_mac",
      botId: "bot_kimi",
      conversationId: "conv_new_mac_1",
    });
    expect(firstRun.saved?.nodes.find(n => n.id === "node_win_build")).toMatchObject({
      kind: "conversation",
      hostId: "host_mac",
      botId: "bot_kimi",
      conversationId: "conv_sum",
    });

    // 3. Cross-host replacement: swap node_mac_arch -> Codex Bot (Studio Mac) and node_win_build -> Claude Bot (Build PC).
    await archNode.locator(".teamwork-node-identity").click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("option").filter({ hasText: "Codex 架构师" }).click();
    await expect(dialog).toBeHidden();

    await buildNode.locator(".teamwork-node-identity").click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("tab", { name: /新建 Bot 对话/ }).click();
    await dialog.getByRole("option").filter({ hasText: "Claude 构建审阅" }).click();
    await expect(dialog).toBeHidden();

    await page.getByLabel("Team work 总任务目标").fill("验证跨主机替换 Bot 分配新会话");
    await page.getByRole("button", { name: "开始执行" }).click();
    await expect.poll(async () => {
      const sends = await page.evaluate(() => (window as unknown as { replaceRunSends: string[] }).replaceRunSends);
      return sends.includes("conv_new_win_1");
    }).toBe(true);
    await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2);

    const secondRun = await page.evaluate(() => ({
      nodeChats: (window as unknown as { replaceRunNodeChats: Array<{ host: string; id: string; title: string }> }).replaceRunNodeChats,
      sends: (window as unknown as { replaceRunSends: string[] }).replaceRunSends,
    }));
    expect(secondRun.nodeChats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ host: "mac", id: "conv_new_mac_2", title: "动态全链路仿真流 · Codex 架构师" }),
        expect.objectContaining({ host: "win", id: "conv_new_win_1", title: "动态全链路仿真流 · Claude 构建审阅" }),
      ]),
    );
    expect(secondRun.sends).toContain("conv_new_mac_2");
    expect(secondRun.sends).toContain("conv_new_win_1");
    expect(secondRun.sends).not.toContain("conv_arch");
    expect(secondRun.sends).not.toContain("conv_build");
  });

  test("aligns candidate list strictly with the left palette: shows offline hosts as offline and lists multi-Bot group chats once", async ({ page }) => {
    await page.goto(`${baseUrl}?seeded=1&idle=1&srvOffline=1&groupChat=1`);

    const palette = page.locator(".teamwork-palette");
    await expect(palette).toBeVisible();
    // Palette shows Cloud Server (offline) and lists the 2-Bot group chat "架构联调群" exactly once.
    await expect(palette.getByText("Cloud Server")).toHaveCount(1);
    await expect(palette.locator(".teamwork-palette-item").filter({ hasText: "架构联调群" })).toHaveCount(1);
    const paletteConvCount = await palette.locator(".teamwork-palette-item").count();

    const node = page.locator('.teamwork-node[data-node-id="node_mac_arch"]');
    await node.locator(".teamwork-node-identity").click();
    const dialog = page.getByRole("dialog", { name: "替换节点 Agent" });
    await expect(dialog).toBeVisible();

    // Conversations tab matches palette count, shows offline Cloud Server clearly marked 离线,
    // and deduplicates multi-Bot group chat "架构联调群" so it appears ONCE (not once per member Bot).
    await expect(dialog.getByRole("option")).toHaveCount(paletteConvCount);
    const groupRow = dialog.getByRole("option").filter({ hasText: "架构联调群" });
    await expect(groupRow).toHaveCount(1);
    await expect(groupRow).toContainText("Codex 架构师");
    await expect(groupRow).toContainText("Kimi 总结员");

    const offlineGroup = dialog.locator('[role="group"][data-host-online="false"]');
    await expect(offlineGroup).toHaveCount(1);
    await expect(offlineGroup).toContainText("Cloud Server");
    await expect(offlineGroup).toContainText("离线");
    await expect(offlineGroup.locator(".teamwork-host-dot.is-online")).toHaveCount(0);

    // Bots tab also includes offline Cloud Server's Bot clearly marked 离线.
    await dialog.getByRole("tab", { name: /新建 Bot 对话/ }).click();
    const offlineBotGroup = dialog.locator('[role="group"][data-host-online="false"]');
    await expect(offlineBotGroup).toHaveCount(1);
    await expect(offlineBotGroup).toContainText("Cloud Server");
    await expect(offlineBotGroup).toContainText("离线");
    await expect(offlineBotGroup.getByRole("option")).toContainText("DeepSeek 数据分析");

    // Searching by the 2nd member Bot ("Kimi") still finds the single deduplicated group chat.
    await dialog.getByRole("tab", { name: /已有会话/ }).click();
    await dialog.getByRole("combobox", { name: "搜索全网 Bot、会话或主机…" }).fill("Kimi 联调");
    await expect(dialog.getByRole("option")).toHaveCount(1);
    await dialog.getByRole("option").first().click();
    await expect(dialog).toBeHidden();
    await expect(node.locator(".teamwork-node-copy strong")).toHaveText("架构联调群");
  });

  test("replace-then-retry saves the updated workflow first and retries on the new Agent (Hub-backed, save-failure abort, and local orchestrator)", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));

    await page.addInitScript(() => {
      const events: Array<{ type: string; detail: unknown }> = [];
      const sends: string[] = [];
      const retryClaims: Array<{ revision: string; nodeId: string; savedNode?: { botId: string; kind: string; conversationId?: string } }> = [];
      const savedList: Array<{ revision: string; nodes: Array<{ id: string; botId: string; kind: string; conversationId?: string }> }> = [];
      Object.assign(window, {
        retryTestEvents: events,
        retryTestSends: sends,
        retryTestClaims: retryClaims,
        retryTestSaved: savedList,
      });
      window.addEventListener("teamwork-fixture-saved", event => {
        const detail = (event as CustomEvent).detail;
        savedList.push(detail);
        events.push({ type: "save", detail: detail.revision });
      });
      window.addEventListener("teamwork-fixture-retry-claimed", event => {
        const detail = (event as CustomEvent).detail;
        retryClaims.push(detail);
        events.push({ type: "claim", detail: detail.revision });
      });
      window.addEventListener("teamwork-fixture-send", event => {
        const detail = (event as CustomEvent<string>).detail;
        sends.push(detail);
        events.push({ type: "send", detail });
      });
    });

    // 1. Hub-backed replace-then-retry: replace failed node_win_build -> fresh Bot Kimi, click 重试 WITHOUT clicking Save first.
    await page.goto(`${baseUrl}?failedRun=1`);
    const failedNode = page.locator('.teamwork-node[data-node-id="node_win_build"]');
    await expect(failedNode).toHaveClass(/is-failed/);
    await expect(failedNode.getByRole("button", { name: "重试" })).toBeVisible();

    await failedNode.locator(".teamwork-node-identity").click();
    const dialog = page.getByRole("dialog", { name: "替换节点 Agent" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("tab", { name: /新建 Bot 对话/ }).click();
    await dialog.getByRole("option").filter({ hasText: "Kimi 总结员" }).click();
    await expect(dialog).toBeHidden();
    await expect(failedNode.locator(".teamwork-node-copy strong")).toHaveText("Kimi 总结员");

    // Draft is unsaved (Save button enabled); clicking 重试 must save FIRST, claim retry on the new revision,
    // and dispatch to the newly allocated chat for Kimi (never stale conv_build).
    await expect(page.getByRole("button", { name: "保存", exact: true })).toBeEnabled();
    await failedNode.getByRole("button", { name: "重试" }).click();
    await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2);
    await expect(page.getByRole("button", { name: "保存", exact: true })).toBeDisabled();

    const hubResult = await page.evaluate(() => ({
      events: (window as unknown as { retryTestEvents: Array<{ type: string; detail: string }> }).retryTestEvents,
      sends: (window as unknown as { retryTestSends: string[] }).retryTestSends,
      claims: (window as unknown as { retryTestClaims: Array<{ revision: string; nodeId: string; savedNode?: { botId: string; kind: string } }> }).retryTestClaims,
      saved: (window as unknown as { retryTestSaved: Array<{ revision: string; nodes: Array<{ id: string; botId: string; kind: string; conversationId?: string }> }> }).retryTestSaved,
    }));

    expect(hubResult.claims).toHaveLength(1);
    expect(hubResult.claims[0]!.revision).not.toBe("rev_failed_1");
    expect(hubResult.claims[0]!.savedNode).toMatchObject({ botId: "bot_kimi", kind: "bot" });
    // First PUT save must happen strictly BEFORE POST retry claim, which happens BEFORE message send.
    const firstSaveIdx = hubResult.events.findIndex(e => e.type === "save");
    const claimIdx = hubResult.events.findIndex(e => e.type === "claim");
    const sendIdx = hubResult.events.findIndex(e => e.type === "send");
    expect(firstSaveIdx).toBeGreaterThanOrEqual(0);
    expect(claimIdx).toBeGreaterThan(firstSaveIdx);
    expect(sendIdx).toBeGreaterThan(claimIdx);
    expect(hubResult.sends).toEqual(["conv_new_mac_1"]);
    expect(hubResult.sends).not.toContain("conv_build");
    expect(hubResult.saved[0]!.revision).toBe(hubResult.claims[0]!.revision);

    // 2. Save failure aborts replace-then-retry with a clear error banner (no claim, no dispatch).
    await page.goto(`${baseUrl}?failedRun=1&draftSaveError=limit`);
    const abortNode = page.locator('.teamwork-node[data-node-id="node_win_build"]');
    await abortNode.locator(".teamwork-node-identity").click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("tab", { name: /新建 Bot 对话/ }).click();
    await dialog.getByRole("option").filter({ hasText: "Kimi 总结员" }).click();
    await expect(dialog).toBeHidden();

    await abortNode.getByRole("button", { name: "重试" }).click();
    await expect(page.getByRole("alert")).toContainText("teamwork_limit");
    const abortResult = await page.evaluate(() => ({
      claims: (window as unknown as { retryTestClaims: unknown[] }).retryTestClaims,
      sends: (window as unknown as { retryTestSends: string[] }).retryTestSends,
    }));
    expect(abortResult.claims).toEqual([]);
    expect(abortResult.sends).toEqual([]);
    await expect(abortNode).toHaveClass(/is-failed/);

    // 3. Local-orchestrator (legacyStorage=1) replace-then-retry persists locally and dispatches to the new conversation.
    await page.evaluate(() => localStorage.clear());
    await page.goto(`${baseUrl}?failedRun=1&legacyStorage=1`);
    const localNode = page.locator('.teamwork-node[data-node-id="node_win_build"]');
    await expect(localNode).toHaveClass(/is-failed/);
    await localNode.locator(".teamwork-node-identity").click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("tab", { name: /已有会话/ }).click();
    await dialog.getByRole("option").filter({ hasText: "发布说明汇总" }).click();
    await expect(dialog).toBeHidden();
    await expect(localNode.locator(".teamwork-node-copy strong")).toHaveText("发布说明汇总");

    await localNode.getByRole("button", { name: "重试" }).click();
    await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2);

    const localResult = await page.evaluate(() => {
      const sends = (window as unknown as { retryTestSends: string[] }).retryTestSends;
      const wfKey = Object.keys(localStorage).find(k => k.startsWith("tarobird:teamwork:workflows:v1:"));
      const savedWorkflows = wfKey ? JSON.parse(localStorage.getItem(wfKey) ?? "[]") : [];
      return { sends, savedWorkflows };
    });
    expect(localResult.sends).toEqual(["conv_sum"]);
    expect(localResult.sends).not.toContain("conv_build");
    expect(localResult.savedWorkflows[0]?.nodes?.find((n: { id: string }) => n.id === "node_win_build")).toMatchObject({
      kind: "conversation",
      botId: "bot_kimi",
      conversationId: "conv_sum",
    });

    expect(errors).toEqual([]);
  });

  test("highlights and scrolls a >120-index current agent into view, preserves keyboard nav across tab and show-more clicks, clears sticky headers, and dismisses on desktop blur", async ({ page }) => {
    await page.goto(`${baseUrl}?seeded=1&idle=1&srvOffline=1&crowdedPicker=1`);
    const node = page.locator('.teamwork-node[data-node-id="node_mac_arch"]');
    const identity = node.locator(".teamwork-node-identity");
    const dialog = page.getByRole("dialog", { name: "替换节点 Agent" });
    const search = dialog.getByRole("combobox", { name: "搜索全网 Bot、会话或主机…" });
    const list = dialog.locator(".teamwork-replace-list");

    // Swap node_mac_arch to an option far past PAGE_ROWS (120): Build PC / 夏季海报 (index 324).
    await identity.click();
    await expect(dialog).toBeVisible();
    await search.fill("Build 海报");
    const targetOption = dialog.getByRole("option").filter({ hasText: "夏季海报" });
    await expect(targetOption).toHaveCount(1);
    await targetOption.click();
    await expect(dialog).toBeHidden();
    await expect(identity.locator(".teamwork-node-copy strong")).toHaveText("夏季海报");
    await expect(node.locator(".teamwork-node-host")).toContainText("Build PC");

    // Re-open picker: expanded limit must NOT be clobbered by post-paint useEffect,
    // current option (>120) must show 当前 badge, be active, and be scrolled into view.
    await identity.click();
    await expect(dialog).toBeVisible();
    await page.waitForTimeout(100);
    const currentOpt = dialog.locator('[role="option"][data-current="true"]');
    await expect(currentOpt).toHaveCount(1);
    await expect(currentOpt).toContainText("夏季海报");
    await expect(currentOpt).toContainText("当前");
    await expect(currentOpt).toHaveClass(/is-active/);

    const visibility = await page.evaluate(() => {
      const listEl = document.querySelector(".teamwork-replace-list")!;
      const curEl = document.querySelector('[role="option"][data-current="true"]')!;
      const lr = listEl.getBoundingClientRect();
      const cr = curEl.getBoundingClientRect();
      return {
        scrollTop: listEl.scrollTop,
        visibleTop: cr.top >= lr.top + 25,
        visibleBottom: cr.bottom <= lr.bottom + 1,
      };
    });
    expect(visibility.scrollTop).toBeGreaterThan(1000);
    expect(visibility.visibleTop).toBe(true);
    expect(visibility.visibleBottom).toBe(true);

    // Pressing Enter while current (>120) is highlighted must NOT swap to clamped row 119.
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(identity.locator(".teamwork-node-copy strong")).toHaveText("夏季海报");

    // Re-open (scrolled down), click Bots tab with empty query -> scrollTop resets to 0
    // and keyboard navigation (ArrowDown + Enter) works immediately without refocusing input.
    await identity.click();
    await expect(dialog).toBeVisible();
    await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(1000);
    await dialog.getByRole("tab", { name: /新建 Bot 对话/ }).click();
    await expect.poll(() => list.evaluate(el => el.scrollTop)).toBe(0);
    await expect(search).toBeFocused();

    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(identity.locator(".teamwork-node-copy strong")).toHaveText("Kimi 总结员");

    // Empty-state "查看「已有会话」中的 N 项结果" button must return focus so ArrowDown + Enter still work.
    await identity.click();
    await expect(dialog).toBeVisible();
    await search.fill("夏季海报");
    const switchBtn = dialog.getByRole("button", { name: /查看「已有会话」中的 2 项结果/ });
    await expect(switchBtn).toBeVisible();
    await switchBtn.click();
    await expect(search).toBeFocused();
    await expect(dialog.getByRole("option")).toHaveCount(2);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(identity.locator(".teamwork-node-copy strong")).toHaveText("夏季海报");
    await expect(node.locator(".teamwork-node-host")).toContainText("Build PC");

    // Clicking "显示更多" all the way until it unmounts must keep focus in search and keep ArrowUp clear of sticky Host header.
    const sumNode = page.locator('.teamwork-node[data-node-id="node_mac_sum"]');
    await sumNode.locator(".teamwork-node-identity").click();
    await expect(dialog).toBeVisible();
    const showMoreBtn = dialog.getByRole("button", { name: "显示更多" });
    await expect(showMoreBtn).toBeVisible();
    while (await showMoreBtn.count()) {
      await showMoreBtn.click();
      await expect(search).toBeFocused();
    }
    await expect(showMoreBtn).toHaveCount(0);
    await expect(search).toBeFocused();

    // Move down past the first viewport then ArrowUp back to ensure active row clears the sticky Host header.
    for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowDown");
    for (let i = 0; i < 8; i++) await page.keyboard.press("ArrowUp");
    const clearance = await page.evaluate(() => {
      const listEl = document.querySelector(".teamwork-replace-list")!;
      const activeEl = listEl.querySelector(".teamwork-replace-row.is-active")!;
      const groupEl = activeEl.closest(".teamwork-replace-group")!;
      const hostEl = groupEl.querySelector(".teamwork-replace-host")!;
      const ar = activeEl.getBoundingClientRect();
      const hr = hostEl.getBoundingClientRect();
      return { activeTop: ar.top, hostBottom: hr.bottom };
    });
    expect(clearance.activeTop).toBeGreaterThanOrEqual(clearance.hostBottom - 1);

    // Tablist ArrowLeft/ArrowRight switches tabs while focused on the tab button.
    const chatTab = dialog.getByRole("tab", { name: /已有会话/ });
    const botTab = dialog.getByRole("tab", { name: /新建 Bot 对话/ });
    await chatTab.focus();
    await page.keyboard.press("ArrowRight");
    await expect(botTab).toHaveAttribute("aria-selected", "true");
    await expect(botTab).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(chatTab).toHaveAttribute("aria-selected", "true");
    await expect(chatTab).toBeFocused();

    // Desktop focus moving outside the popover dismisses it cleanly without leaking Tab onto canvas controls.
    await page.getByRole("textbox", { name: "工作流名称" }).focus();
    await expect(dialog).toBeHidden();
  });

  test("mobile bottom sheet blocks touch tap-through on backdrop, adapts to native keyboard overlay & Android safe area, and traps Tab focus", async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    try {
      await page.goto(`${baseUrl}?seeded=1&idle=1&srvOffline=1`);
      await expect(page.getByRole("button", { name: "展开左侧会话栏", exact: true })).toBeVisible();

      const node = page.locator('.teamwork-node[data-node-id="node_mac_arch"]');
      const identity = node.locator(".teamwork-node-identity");
      const grantCheckbox = page.getByRole("checkbox", { name: "Studio Mac · Codex 架构师 → Build PC · Claude 构建审阅" });
      const backBtn = page.getByRole("button", { name: "返回聊天" });
      const dialog = page.getByRole("dialog", { name: "替换节点 Agent" });

      await expect(grantCheckbox).not.toBeChecked();

      // Open sheet and tap directly over an underlying interactive checkbox on the dimmed backdrop.
      const grantBox = (await grantCheckbox.boundingBox())!;
      await identity.tap();
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveClass(/is-sheet/);
      const sheetBox = (await dialog.boundingBox())!;
      expect(grantBox.y + grantBox.height).toBeLessThan(sheetBox.y);

      await page.touchscreen.tap(grantBox.x + grantBox.width / 2, grantBox.y + grantBox.height / 2);
      await expect(dialog).toBeHidden();
      // Underlying checkbox must NOT have received a tap-through!
      await expect(grantCheckbox).not.toBeChecked();

      // Re-open and tap directly over the "返回聊天" button on the dimmed backdrop -> closes sheet without leaving workspace.
      const backBox = (await backBtn.boundingBox())!;
      await identity.tap();
      await expect(dialog).toBeVisible();
      expect(backBox.y + backBox.height).toBeLessThan(sheetBox.y);
      await page.touchscreen.tap(backBox.x + backBox.width / 2, backBox.y + backBox.height / 2);
      await expect(dialog).toBeHidden();
      await expect(page.getByTestId("closed-state")).toHaveCount(0);
      await expect(page.locator(".teamwork-node")).toHaveCount(4);

      // Re-open sheet to verify Android safe-area token & native overlay soft keyboard geometry.
      await identity.tap();
      await expect(dialog).toBeVisible();

      // iOS safe area uses --app-safe-bottom (34px), while Android native insets collapse it to 0px (no double padding).
      const safeAreaPadding = await page.evaluate(() => {
        const root = document.documentElement;
        const sheet = document.querySelector(".teamwork-replace-popover.is-sheet") as HTMLElement;
        root.style.setProperty("--safe-area-inset-bottom", "34px");
        delete root.dataset.nativeInsets;
        const iosPad = getComputedStyle(sheet).paddingBottom;
        root.dataset.nativeInsets = "android";
        const androidPad = getComputedStyle(sheet).paddingBottom;
        delete root.dataset.nativeInsets;
        return { iosPad, androidPad };
      });
      expect(safeAreaPadding.iosPad).toBe("34px");
      expect(safeAreaPadding.androidPad).toBe("0px");

      // Native keyboard overlay mode: sheet lifts directly above keyboard and clears top safe area.
      await page.evaluate(() => {
        const root = document.documentElement;
        root.dataset.keyboardResize = "overlay";
        root.dataset.keyboardOpen = "true";
        root.style.setProperty("--app-height", "500px");
        root.style.setProperty("--app-top", "0px");
        root.style.setProperty("--shell-height", "500px");
        root.style.setProperty("--shell-top", "0px");
        root.style.setProperty("--app-safe-top", "44px");
      });
      const readKbMetrics = () =>
        page.evaluate(() => {
          const sheet = document.querySelector(".teamwork-replace-popover.is-sheet") as HTMLElement;
          const input = sheet.querySelector('input[role="combobox"]') as HTMLElement;
          const row = sheet.querySelector('[role="option"]') as HTMLElement;
          const sr = sheet.getBoundingClientRect();
          const ir = input.getBoundingClientRect();
          const rr = row.getBoundingClientRect();
          return {
            paddingBottom: getComputedStyle(sheet).paddingBottom,
            sheetTop: sr.top,
            sheetBottom: sr.bottom,
            inputBottom: ir.bottom,
            rowBottom: rr.bottom,
          };
        });
      // Wait for the 160ms sheet-in translateY animation to settle before checking exact bounding rects.
      await expect.poll(async () => (await readKbMetrics()).sheetBottom).toBeLessThanOrEqual(501);
      const kbMetrics = await readKbMetrics();
      expect(kbMetrics.paddingBottom).toBe("0px");
      expect(kbMetrics.sheetBottom).toBeLessThanOrEqual(501);
      expect(kbMetrics.sheetTop).toBeGreaterThanOrEqual(44);
      expect(kbMetrics.inputBottom).toBeLessThanOrEqual(500);
      expect(kbMetrics.rowBottom).toBeLessThanOrEqual(500);

      // Clean up keyboard state and verify aria-modal Tab / Shift+Tab focus trap stays inside the sheet.
      await page.evaluate(() => {
        const root = document.documentElement;
        delete root.dataset.keyboardOpen;
        delete root.dataset.keyboardResize;
        root.style.removeProperty("--app-height");
        root.style.removeProperty("--app-top");
        root.style.removeProperty("--shell-height");
        root.style.removeProperty("--shell-top");
        root.style.removeProperty("--app-safe-top");
        root.style.removeProperty("--safe-area-inset-bottom");
      });
      await expect(dialog).toHaveAttribute("aria-modal", "true");
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press("Tab");
        const inside = await page.evaluate(() => Boolean(document.activeElement?.closest(".teamwork-replace-popover")));
        expect(inside).toBe(true);
      }
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press("Shift+Tab");
        const inside = await page.evaluate(() => Boolean(document.activeElement?.closest(".teamwork-replace-popover")));
        expect(inside).toBe(true);
      }
    } finally {
      await context.close();
    }
  });

  for (const locale of [
    {
      lang: "en",
      dialogName: "Replace node Agent",
      cue: "Replace",
      botTab: /New Bot chat/,
      chatTab: /Existing session/,
      searchLabel: "Search Bots, conversations, or hosts…",
      currentBadge: "Active",
    },
    {
      lang: "ja",
      dialogName: "ノードの Agent を変更",
      cue: "変更",
      botTab: /新規 Bot 会話/,
      chatTab: /既存のセッション/,
      searchLabel: "Bot・会話・ホストを検索…",
      currentBadge: "アクティブ",
    },
  ] as const) {
    test(`renders complete localized UI and swaps cleanly in ${locale.lang}`, async ({ page }) => {
      await page.goto(`${baseUrl}?seeded=1&idle=1&srvOffline=1&lang=${locale.lang}`);
      const node = page.locator('.teamwork-node[data-node-id="node_mac_arch"]');
      const identity = node.locator(".teamwork-node-identity");
      await expect(identity.locator(".teamwork-node-replace-cue")).toHaveText(locale.cue);

      await identity.click();
      const dialog = page.getByRole("dialog", { name: locale.dialogName });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("tab", { name: locale.botTab })).toBeVisible();
      await expect(dialog.getByRole("tab", { name: locale.chatTab })).toBeVisible();
      await expect(dialog.getByRole("combobox", { name: locale.searchLabel })).toBeVisible();
      await expect(dialog.locator('[role="option"][data-current="true"]')).toContainText(locale.currentBadge);

      await dialog.getByRole("tab", { name: locale.botTab }).click();
      await dialog.getByRole("option").filter({ hasText: "Claude 构建审阅" }).click();
      await expect(dialog).toBeHidden();
      await expect(identity.locator(".teamwork-node-copy strong")).toHaveText("Claude 构建审阅");
      await expect(page.locator(".teamwork-edge-pill")).toHaveCount(4);
    });
  }

  test("captures zh, en, ja, dark and mobile screenshots for visual QA", async ({ page }) => {
    const outDir = process.env.TEAMWORK_QA_DIR;
    test.skip(!outDir, "Requires TEAMWORK_QA_DIR");

    const waitPopoverSettled = async () => {
      const popover = page.locator(".teamwork-replace-popover");
      await expect(popover).toBeVisible();
      await expect.poll(() => popover.evaluate(el => getComputedStyle(el).opacity)).toBe("1");
      await page.waitForTimeout(120);
    };

    for (const [name, query] of [
      ["replace-zh-light.png", "?seeded=1&idle=1&srvOffline=1&groupChat=1&theme=light&lang=zh"],
      ["replace-zh-dark.png", "?seeded=1&idle=1&srvOffline=1&groupChat=1&theme=dark&lang=zh"],
      ["replace-en-light.png", "?seeded=1&idle=1&srvOffline=1&groupChat=1&theme=light&lang=en"],
      ["replace-ja-light.png", "?seeded=1&idle=1&srvOffline=1&groupChat=1&theme=light&lang=ja"],
    ] as const) {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(`${baseUrl}${query}`);
      // Open on top-row node_win_build and switch to Existing session tab so all 3 hosts
      // (including deduplicated group chat & offline Cloud Server) are visible together.
      await page.locator('.teamwork-node[data-node-id="node_win_build"] .teamwork-node-identity').click();
      await waitPopoverSettled();
      await page.locator(".teamwork-replace-tabs button").nth(1).click();
      await page.waitForTimeout(120);
      await page.screenshot({ path: path.join(outDir!, name) });
    }

    for (const [name, lang] of [
      ["replace-mobile-zh-390.png", "zh"],
      ["replace-mobile-en-390.png", "en"],
      ["replace-mobile-ja-390.png", "ja"],
    ] as const) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${baseUrl}?seeded=1&idle=1&srvOffline=1&groupChat=1&theme=light&lang=${lang}`);
      await expect(page.locator("aside.teamwork-palette")).toHaveCount(0);
      await page.locator('.teamwork-node[data-node-id="node_mac_arch"] .teamwork-node-identity').click();
      await waitPopoverSettled();
      await page.mouse.move(0, 0);
      await page.screenshot({ path: path.join(outDir!, name) });
    }
  });
});
