import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { messageAction } from "./fixtures/message-actions.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";

for (const phone of [false, true]) {
  test.describe(phone ? "phone viewport" : "desktop", () => {
    test.use({ serviceWorkers: "block", ...(phone ? { viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true } : {}) });
    test("lists whole-group work items across topics and opens the authorized ticket and its queue", async ({ page }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "group-work-items-"));
      const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
      try {
        await hub.profile.update({ name: "创作主机", revision: (await hub.profile.read()).revision });
        await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,role,online) VALUES('script','分镜统筹','fixture','dispatcher',1),('review','素材复核','fixture','dispatcher',1)");
        const group = await hub.store.createConversation("owner", ["script", "review"], "AI 剧情协作组", "group", { type: "group" });
        const topic = await hub.store.createConversation("owner", [], "分镜专项", "topic", { parentId: group.id });
        const unrelated = await hub.store.createConversation("owner", ["script"], "其他项目", "direct");
        const create = (botId: string, conversationId: string, requestId: string, title: string, request = title) =>
          hub.dispatch.create({ kind: "owner", userId: "owner" }, botId, { conversationId, requestId, title, request });
        const active = await create("script", group.id, "running", "检查开场分镜");
        await create("review", topic.id, "planned", "整理配乐备选", "给第三幕整理三首候选配乐");
        const finished = await create("script", topic.id, "closed", "交付片头字幕");
        const outside = await create("script", unrelated.id, "unrelated", "另一个项目的工单");
        await hub.store.db.run("UPDATE dispatch_tickets SET status='needs_review' WHERE id IN (?,?)", [active.id, outside.id]);
        await hub.store.db.run("UPDATE dispatch_tickets SET status='done' WHERE id=?", [finished.id]);

        await page.goto(hub.url);
        await page.getByLabel("主机名称", { exact: true }).fill("创作主机");
        await preparePairing(page, hub);
        await page.getByRole("button", { name: "配对此设备", exact: true }).click();
        await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
        await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
        await waitForClientOnline(page);
        await selectConversation(page, group.title);
        await page.getByRole("button", { name: /^群组活动 ·/ }).click();
        const dialog = page.getByRole("dialog", { name: "群组活动", exact: true });
        await dialog.getByRole("button", { name: "全群事项", exact: true }).click();
        const work = dialog.getByRole("region", { name: "全群事项", exact: true });
        await expect(work.getByRole("region", { name: "进行中", exact: true })).toContainText("检查开场分镜");
        await expect(work.getByRole("region", { name: "已计划", exact: true })).toContainText("整理配乐备选");
        await expect(work.getByRole("region", { name: "已关闭", exact: true })).toContainText("交付片头字幕");
        await expect(work).not.toContainText("另一个项目的工单");
        const attention = work.getByRole("checkbox", { name: "只看需要我处理的事项", exact: true });
        await attention.check();
        await expect(work.getByRole("button", { name: /检查开场分镜.*待你验收/ })).toBeVisible();
        await expect(work.getByRole("region", { name: "已计划", exact: true })).toHaveCount(0);
        await expect(work).not.toContainText("另一个项目的工单");
        await attention.uncheck();
        await expect(work.getByRole("region", { name: "已计划", exact: true })).toContainText("整理配乐备选");
        if (process.env.GROUP_ACTIVITY_SCREENSHOTS) {
          await page.screenshot({ animations: "disabled", path: path.join(process.env.GROUP_ACTIVITY_SCREENSHOTS, `group-work-items-${phone ? "phone" : "desktop"}.png`) });
        }
        await work.getByRole("combobox", { name: "负责成员" }).selectOption("local:review");
        await expect(work.getByRole("button", { name: /整理配乐备选/ })).toBeVisible();
        await expect(work).not.toContainText("检查开场分镜");
        await expect(work).not.toContainText("交付片头字幕");
        await work.getByRole("button", { name: /整理配乐备选/ }).click();
        await expect(work.getByText("给第三幕整理三首候选配乐", { exact: true })).toBeVisible();
        await work.getByRole("button", { name: "打开工单队列", exact: true }).click();
        await expect(page.getByRole("heading", { name: topic.title, exact: true, level: 1 })).toBeVisible();
        const queue = page.getByRole("region", { name: "工单", exact: true }).filter({ hasText: "整理配乐备选" });
        await expect(queue.locator(".dispatch-tickets-trigger")).toHaveAttribute("aria-expanded", "true");

        await page.getByRole("button", { name: /^群组活动 ·/ }).click();
        await dialog.getByRole("button", { name: "全群事项", exact: true }).click();
        await expect(work.getByRole("button", { name: /检查开场分镜/ })).toBeVisible();
        await hub.store.db.run("UPDATE dispatch_tickets SET status='done' WHERE id=?", [active.id]);
        await expect(work.getByRole("region", { name: "已关闭", exact: true })).toContainText("检查开场分镜", { timeout: 10_000 });
      } finally {
        await page.close();
        await hub.close();
        await rm(root, { recursive: true, force: true });
      }
    });

    test("sends to the selected lead and follows two project items through independent review and rework", async ({ page }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "group-project-items-"));
      const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
      try {
        await hub.profile.update({ name: "创作主机", revision: (await hub.profile.read()).revision });
        await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('lead','统筹','fixture',1),('writer','文案','fixture',1),('tester','测试','fixture',1)");
        const group = await hub.store.createConversation("owner", ["lead", "writer", "tester"], "发布项目", "project", { type: "group" });
        await page.goto(hub.url);
        await page.getByLabel("主机名称", { exact: true }).fill("创作主机");
        await preparePairing(page, hub);
        await page.getByRole("button", { name: "配对此设备", exact: true }).click();
        await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
        await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
        await waitForClientOnline(page);
        await selectConversation(page, group.title);
        await page.getByRole("button", { name: "打开全群事项", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "群组活动", exact: true });
        const work = dialog.getByRole("region", { name: "全群事项", exact: true });
        await work.getByRole("button", { name: "请负责人分派任务", exact: true }).click();
        await work.getByRole("combobox", { name: "负责人", exact: true }).selectOption("lead");
        await work.getByRole("textbox", { name: "项目请求", exact: true }).fill("请文案起草发布说明，请测试检查登录。");
        const screenshot = async (surface: string) => {
          if (process.env.GROUP_ACTIVITY_SCREENSHOTS) {
            await page.screenshot({ animations: "disabled", path: path.join(process.env.GROUP_ACTIVITY_SCREENSHOTS, `group-project-${surface}-${phone ? "phone" : "desktop"}.png`) });
          }
        };
        await screenshot("kickoff");
        await work.getByRole("button", { name: "发送请求", exact: true }).click();
        await expect(work.getByText(/请求已加入发送队列/)).toBeVisible();
        const original = () => hub.store.db.get<{ id: string; group_recipient_keys_json: string }>(
          "SELECT id,group_recipient_keys_json FROM messages WHERE conversation_id=? AND author_type='user' AND client_msg_id LIKE 'project_%'",
          [group.id]);
        await expect.poll(async () => (await original())?.group_recipient_keys_json).toBe('["local:lead"]');
        const request = (await original())!.id;
        const reply = async (botId: string, replyTo: string, text: string) => {
          await hub.store.publishBotMessage(botId, { conversationId: group.id, replyTo, status: "complete", blocks: [{ type: "text", text }] });
          await hub.store.acknowledgeDelivery(botId, replyTo, { outcome: "completed" });
          await hub.groupHandoffs.localTurnSettled(botId, replyTo, { outcome: "completed" });
        };
        const latest = async (taskId: string) => (await hub.store.db.get<{ id: string; line_message_id: string }>(
          `SELECT handoff.id,handoff.line_message_id FROM group_project_task_steps step JOIN group_handoffs handoff ON handoff.id=step.handoff_id
           WHERE step.task_id=? ORDER BY handoff.rowid DESC LIMIT 1`, [taskId]))!;
        await reply("lead", request, "[task] @文案 起草发布说明\n[task] @测试 检查登录");
        const tasks = await hub.store.db.all<{ id: string; worker_key: string }>(
          "SELECT id,worker_key FROM group_project_tasks WHERE input_id=? ORDER BY worker_key", [request]);
        expect(tasks.map(task => task.worker_key)).toEqual(["local:tester", "local:writer"]);
        const [b, a] = tasks;
        await reply("writer", (await latest(a!.id)).line_message_id, "发布说明初稿。");
        // The lead starts reviewing A and parks it while B goes through rework.
        const reviewA = await latest(a!.id);
        await hub.groupHandoffs.deliveryMessage("lead", await hub.store.messageForUser("owner", reviewA.line_message_id));
        await reply("tester", (await latest(b!.id)).line_message_id, "登录正常。");
        const aRow = work.getByRole("button", { name: /起草发布说明.*验收中/ });
        const bRow = work.getByRole("button", { name: /检查登录.*待负责人验收/ });
        await expect(aRow).toBeVisible({ timeout: 12_000 });
        await expect(bRow).toBeVisible();
        await reply("lead", reviewA.line_message_id, "[progress] 暂挂文案验收。");
        const parked = work.getByRole("button", { name: /起草发布说明.*已报告进度/ });
        await expect(parked).toBeVisible();
        await reply("lead", (await latest(b!.id)).line_message_id, "[revise] 增加错误密码的测试。");
        await expect(work.getByRole("button", { name: /检查登录.*待返工/ })).toBeVisible({ timeout: 12_000 });
        await reply("tester", (await latest(b!.id)).line_message_id, "错误密码会按预期显示提醒。");
        await reply("lead", (await latest(b!.id)).line_message_id, "验收通过。");
        const finished = work.getByRole("region", { name: "已关闭", exact: true }).getByRole("button", { name: /检查登录.*验收完成/ });
        await expect(finished).toBeVisible({ timeout: 12_000 });
        await expect(parked).toBeVisible();
        await finished.click();
        await expect(work.getByText("返工轮次", { exact: true }).locator("..")).toContainText("1");
        await expect(work.getByRole("button", { name: "查看本阶段回复", exact: true })).toBeVisible();
        await screenshot("items");
        await work.getByRole("button", { name: "查看本阶段回复", exact: true }).click();
        await expect(dialog).toBeHidden();
        await expect(page.getByRole("main").getByText("验收通过。", { exact: true })).toBeVisible();

        await page.getByRole("button", { name: "打开全群事项", exact: true }).click();
        await parked.click();
        await expect(work.getByText("发起人可打开本阶段回复，引用进度并仅选择验收人回复，以继续这项验收。")).toBeVisible();
        await work.getByRole("button", { name: "查看本阶段回复", exact: true }).click();
        await expect(dialog).toBeHidden();
        const progress = page.locator(".message").filter({ hasText: "暂挂文案验收。" });
        await messageAction(page, progress, "引用回复");
        await messageAction(page, progress, "回复 统筹");
        const replyId = await progress.getAttribute("data-message-id");
        await expect(page.locator(".reply-preview")).toContainText("暂挂文案验收。");
        await page.getByRole("textbox", { name: "消息", exact: true }).fill("现在请继续验收。");
        await page.getByRole("button", { name: "发送消息", exact: true }).click();
        const sent = async () => (await hub.store.snapshot("owner", group.id)).messages.find(message =>
          message.authorType === "user" && message.blocks.some(block => block.type === "text" && block.text === "现在请继续验收。"));
        await expect.poll(sent).toMatchObject({ replyTo: replyId, groupRecipientKeys: ["local:lead"] });
        const followUp = (await sent())!;
        const resumed = await hub.groupHandoffs.deliveryMessage("lead", followUp);
        expect(resumed.blocks[0]).toMatchObject({ text: expect.stringContaining("发布说明初稿。") });
        await reply("lead", followUp.id, `[answer ${reviewA.id}] 文案验收通过。`);
        await page.getByRole("button", { name: "打开全群事项", exact: true }).click();
        const closedA = work.getByRole("region", { name: "已关闭", exact: true }).getByRole("button", { name: /起草发布说明.*验收完成/ });
        await expect(closedA).toBeVisible();
        await closedA.click();
        await work.getByRole("button", { name: "查看本阶段回复", exact: true }).click();
        await expect(page.locator(".message.bot").getByText("文案验收通过。", { exact: false })).toBeVisible();

        const approval = await hub.store.publishBotMessage("lead", { conversationId: group.id, replyTo: request, status: "complete",
          blocks: [{ type: "card", title: "确认查看登录日志", elements: [{ type: "button", text: "允许此次", actionId: "allow", value: { cctb_lark: "approval", decision: "allow_once", requestId: "approval" } }] }] });
        await page.getByRole("button", { name: "1 项待处理请求", exact: true }).click();
        const dock = page.getByRole("dialog", { name: "群组待处理请求", exact: true });
        await expect(dock.getByText("确认查看登录日志", { exact: true })).toBeVisible();
        await screenshot("approval");
        await dock.getByRole("button", { name: "允许此次", exact: true }).click();
        await expect.poll(async () => (await hub.store.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM action_deliveries WHERE bot_id='lead' AND conversation_id=?", [group.id]))?.count).toBe(1);
        await hub.store.publishBotMessage("lead", { id: approval.id, conversationId: group.id, blocks: [{ type: "text", text: "已处理。" }] });
        await expect(dock.getByText("当前没有待处理的群组请求", { exact: true })).toBeVisible();
      } finally {
        await page.close();
        await hub.close();
        await rm(root, { recursive: true, force: true });
      }
    });
  });
}
