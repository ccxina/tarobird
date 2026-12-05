import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { isPhone, mobileHome, openMobileHome, selectConversation, waitForClientOnline } from "./fixtures/mobile.js";

async function openRootGroup(page: Page, groupTitle: string) {
  if (!isPhone(page)) return selectConversation(page, groupTitle);
  await openMobileHome(page);
  await mobileHome(page).getByRole("navigation", { name: "主导航" }).getByRole("button", { name: /^消息/ }).click();
  await mobileHome(page).locator(".mh-row").filter({ has: page.getByText(groupTitle, { exact: true }) }).click();
  // The phone inbox may land on its most recent unread topic when opened.
  const root = page.getByRole("heading", { name: groupTitle, exact: true, level: 1 });
  const topics = page.getByRole("button", { name: /全部话题$/ });
  await expect(root.or(topics).first()).toBeVisible();
  if (!await root.isVisible()) {
    await topics.click();
    await page.getByRole("dialog", { name: "群内话题", exact: true }).getByRole("button", { name: /^默认讨论/ }).click();
  }
  await expect(root).toBeVisible();
}

for (const phone of [false, true]) {
  test.describe(phone ? "phone viewport" : "desktop", () => {
    test.use({ serviceWorkers: "block", ...(phone ? { viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true } : {}) });
    test("answers an old group topic’s approval through the authoritative group dock", async ({ page }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "group-attention-"));
      const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
      try {
        await hub.profile.update({ name: "创作主机", revision: (await hub.profile.read()).revision });
        await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('lead','统筹','fixture',1)");
        const group = await hub.store.createConversation("owner", ["lead"], "发布项目", "project", { type: "group" });
        const topic = await hub.store.createConversation("owner", [], "发布检查", "review", { parentId: group.id });
        const outside = await hub.store.createConversation("owner", ["lead"], "另一个项目", "outside");
        const approval = (conversationId: string, title: string) => hub.store.publishBotMessage("lead", { conversationId, status: "complete", blocks: [{
          type: "card", title, elements: [{ type: "button", text: "允许此次", actionId: "allow", value: { cctb_lark: "approval", decision: "allow_once", requestId: "approval" } }],
        }] });
        for (let n = 0; n < 64; n++) {
          await hub.store.publishBotMessage("lead", { conversationId: topic.id, status: "complete", blocks: [{
            type: "card", elements: [{ type: "column", disabled: true, children: [{
              type: "button", text: "不应显示", actionId: "disabled", value: { cctb_lark: "approval", requestId: "fixture", decision: "allow_once" },
            }] }],
          }] });
        }
        const earlier = await approval(topic.id, "确认查看发布日志");
        await approval(outside.id, "私聊审批");
        for (let n = 0; n < 55; n++) {
          await hub.store.publishBotMessage("lead", { conversationId: topic.id, status: "complete", blocks: [{ type: "text", text: `检查记录 ${n}` }] });
        }
        expect((await hub.store.listMessages("owner", topic.id)).messages.some(message => message.id === earlier.id)).toBe(false);

        await page.goto(hub.url);
        await page.getByLabel("主机名称", { exact: true }).fill("创作主机");
        await preparePairing(page, hub);
        await page.getByRole("button", { name: "配对此设备", exact: true }).click();
        await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
        await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
        await waitForClientOnline(page);
        await openRootGroup(page, group.title);
        const requests = page.getByRole("button", { name: "1 项待处理请求", exact: true });
        const dock = page.getByRole("dialog", { name: "群组待处理请求", exact: true });
        await requests.click();
        await expect(dock).toContainText(topic.title);
        await expect(dock).toContainText("确认查看发布日志");
        await expect(dock).not.toContainText("私聊审批");

        await dock.getByRole("button", { name: "打开事项来源", exact: true }).click();
        await expect(page.getByRole("heading", { name: topic.title, exact: true, level: 1 })).toBeVisible();
        await expect(page.locator(`[data-message-id="${earlier.id}"]`)).toBeInViewport();
        await requests.click();
        await dock.getByRole("button", { name: "允许此次", exact: true }).click();
        await expect.poll(async () => await hub.store.db.get<{ id: string }>(
          "SELECT json_extract(params_json,'$.messageId') AS id FROM action_deliveries WHERE conversation_id=? AND bot_id='lead'",
          [topic.id])).toEqual({ id: earlier.id });
        await hub.store.publishBotMessage("lead", { id: earlier.id, conversationId: topic.id, status: "complete", blocks: [{ type: "text", text: "审批已处理。" }] });
        await expect(dock.getByText("当前没有待处理的群组请求", { exact: true })).toBeVisible();
      } finally {
        await page.close();
        await hub.close();
        await rm(root, { recursive: true, force: true });
      }
    });
    test("shows the same actionable rows before and after filtering and handles their original cards", async ({ page }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "group-items-attention-"));
      const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
      try {
        await hub.profile.update({ name: "项目主机", revision: (await hub.profile.read()).revision });
        await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('lead','统筹','fixture',1),('reviewer','复核','fixture',1)");
        const group = await hub.store.createConversation("owner", ["lead", "reviewer"], "发布项目", "project", { type: "group" });
        const review = await hub.store.createConversation("owner", [], "上线检查", "review", { parentId: group.id });
        const copy = await hub.store.createConversation("owner", [], "文案方案", "copy", { parentId: group.id });
        const outside = await hub.store.createConversation("owner", ["lead"], "个人会话", "outside");
        const approvalPrompt = (await hub.store.sendMessage("owner", {
          conversationId: review.id, clientMsgId: "approval_prompt", text: "核对上线检查日志", mentions: ["lead"], attachments: [],
        })).message;
        const questionPrompt = (await hub.store.sendMessage("owner", {
          conversationId: copy.id, clientMsgId: "question_prompt", text: "C-1 处理文案方案", mentions: ["reviewer", "lead"], attachments: [],
        })).message;
        await hub.store.db.run("UPDATE deliveries SET dispatched=1 WHERE message_id IN (?,?)", [approvalPrompt.id, questionPrompt.id]);
        const approval = (conversationId: string, title: string, replyTo?: string) => hub.store.publishBotMessage("lead", { conversationId, replyTo, status: "complete", blocks: [{
          type: "card", title, elements: [{ type: "button", text: "允许此次", actionId: "allow_check", value: { cctb_lark: "approval", decision: "allow_once", requestId: "approve_check" } }],
        }] });
        const pendingApproval = await approval(review.id, "批准查看检查日志", approvalPrompt.id);
        await approval(outside.id, "私聊审批不得显示");
        const question = await hub.store.publishBotMessage("reviewer", { conversationId: copy.id, replyTo: questionPrompt.id, status: "complete", blocks: [{
          type: "card", title: "请选择发布版本", elements: [{ type: "form", extra: { tarocub_questions: {
            version: 1, requestId: "pick_copy", questions: [{ header: "发布版本", question: "要发布哪个版本？", multiSelect: false,
              required: true, allowFreeText: false, options: [{ label: "使用短版" }, { label: "使用长版" }] }],
          } }, children: [{ type: "button", name: "askq_submit", text: "提交", actionId: "answer_copy", extra: { form_action_type: "submit" } }] }],
        }] });
        for (let n = 0; n < 55; n++) await hub.store.publishBotMessage("lead", { conversationId: review.id, status: "complete", blocks: [{ type: "text", text: `检查记录 ${n}` }] });
        expect((await hub.store.listMessages("owner", review.id)).messages.some(message => message.id === pendingApproval.id)).toBe(false);

        await page.goto(hub.url);
        await page.getByLabel("主机名称", { exact: true }).fill("项目主机");
        await preparePairing(page, hub);
        await page.getByRole("button", { name: "配对此设备", exact: true }).click();
        await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
        await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
        await waitForClientOnline(page);
        await openRootGroup(page, group.title);
        await expect(page.getByRole("button", { name: "2 项待处理请求", exact: true })).toBeVisible();

        const dialog = page.getByRole("dialog", { name: "群组活动", exact: true });
        const work = dialog.getByRole("region", { name: "全群事项", exact: true });
        const filter = work.getByRole("checkbox", { name: "只看需要我处理的事项", exact: true });
        const openItems = async () => {
          await page.getByRole("button", { name: /^群组活动 ·/ }).click();
          await dialog.getByRole("button", { name: "全群事项", exact: true }).click();
        };
        const running = work.getByRole("region", { name: "进行中", exact: true });
        const approveRow = work.getByRole("button", { name: /批准查看检查日志.*统筹.*上线检查.*等待审批/ });
        const questionRow = work.getByRole("button", { name: /请选择发布版本.*复核.*文案方案.*待你回答/ });
        const sameRunningRows = async () => {
          await expect(running.getByRole("button", { name: /批准查看检查日志.*等待审批/ })).toBeVisible();
          await expect(running.getByRole("button", { name: /请选择发布版本.*待你回答/ })).toBeVisible();
          await expect(approveRow).toHaveCount(1);
          await expect(questionRow).toHaveCount(1);
        };
        const planned = work.getByRole("region", { name: "已计划", exact: true });
        await openItems();
        await sameRunningRows();
        await expect(work.getByText("核对上线检查日志", { exact: true })).toHaveCount(0);
        // The other recipient of the same prompt still has its own delivery.
        await expect(planned.getByRole("button", { name: /C-1 处理文案方案.*统筹.*已交给 Bot/ })).toBeVisible();
        await expect(planned.getByRole("button", { name: /C-1 处理文案方案.*复核/ })).toHaveCount(0);
        await filter.check();
        await sameRunningRows();
        await expect(work).not.toContainText("私聊审批不得显示");
        await work.getByRole("combobox", { name: "负责成员" }).selectOption("local:lead");
        await expect(approveRow).toBeVisible();
        await expect(questionRow).toHaveCount(0);
        await filter.uncheck();
        await expect(approveRow).toBeVisible();
        await approveRow.click();
        await expect(page.getByRole("heading", { name: review.title, exact: true, level: 1 })).toBeVisible();
        const originalApproval = page.locator(`[data-message-id="${pendingApproval.id}"]`);
        await expect(originalApproval).toBeInViewport();
        await originalApproval.getByRole("button", { name: "允许此次", exact: true }).click();
        const delivery = (conversationId: string) => hub.store.db.get<{ message: string; action: string }>(
          "SELECT json_extract(params_json,'$.messageId') AS message,json_extract(params_json,'$.actionId') AS action FROM action_deliveries WHERE conversation_id=?", [conversationId]);
        await expect.poll(() => delivery(review.id)).toMatchObject({ message: pendingApproval.id, action: "allow_check" });
        await hub.store.publishBotMessage("lead", { id: pendingApproval.id, conversationId: review.id, status: "complete", blocks: [{ type: "text", text: "审批完成。" }] });
        await hub.store.acknowledgeDelivery("lead", approvalPrompt.id, { outcome: "completed" });

        await openItems();
        await filter.check();
        await expect(questionRow).toBeVisible();
        await expect(approveRow).toHaveCount(0);
        await questionRow.click();
        await expect(page.getByRole("heading", { name: copy.title, exact: true, level: 1 })).toBeVisible();
        const originalQuestion = page.locator(`[data-message-id="${question.id}"]`);
        await originalQuestion.getByText("使用短版", { exact: true }).click();
        await originalQuestion.getByRole("button", { name: "提交", exact: true }).click();
        await expect.poll(() => delivery(copy.id)).toMatchObject({ message: question.id, action: "answer_copy" });
        await hub.store.publishBotMessage("reviewer", { id: question.id, conversationId: copy.id, status: "complete", blocks: [{ type: "text", text: "已收到选择。" }] });
        await hub.store.acknowledgeDelivery("reviewer", questionPrompt.id, { outcome: "completed" });
        await openItems();
        await filter.check();
        await expect(work.getByText("当前没有需要你处理的事项", { exact: true })).toBeVisible();
        await filter.uncheck();
        const closed = work.getByRole("region", { name: "已关闭", exact: true });
        await expect(closed.getByRole("button", { name: /C-1 处理文案方案.*复核.*已回复/ })).toBeVisible();
        await expect(approveRow).toHaveCount(0);
        await expect(questionRow).toHaveCount(0);
      } finally {
        await page.close();
        await hub.close();
        await rm(root, { recursive: true, force: true });
      }
    });
  });
}
