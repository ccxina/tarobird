import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";
import { holdMessage } from "./fixtures/message-actions.js";
import { recordMessageRowRenders } from "./fixtures/message-row-renders.js";

for (const phone of [false, true]) {
  test.describe(phone ? "phone viewport" : "desktop", () => {
    test.use({ serviceWorkers: "block", ...(phone ? { viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true } : {}) });
    test("shows live per-member activity, scopes it to the current topic and locates its source", async ({ page }, info) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "group-member-activity-"));
      const hub = await HubServer.start({ stateDir: path.join(root, "owner"), clientDir: path.resolve("dist") });
      const peer = await HubServer.start({ stateDir: path.join(root, "peer"), origins: [hub.url] });
      try {
        await hub.profile.update({ name: "创作主机", revision: (await hub.profile.read()).revision });
        await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','故事编辑','fixture',1),('beta','素材审查','fixture',1),('gamma','项目统筹','fixture',1)");
        await peer.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','故事编辑','fixture',1)");
        await peer.profile.update({ name: "制作主机", revision: (await peer.profile.read()).revision });
        hub.crossHostGroups.registerPeer({ hostId: "production", hostName: "制作主机", publicKey: peer.auth.publicKey, url: peer.url });
        peer.crossHostGroups.registerPeer({ hostId: "owner_peer", hostName: "协作主机", publicKey: hub.auth.publicKey, url: hub.url });
        await peer.crossHostGroups.grantPeerBot(hub.auth.publicKey, "alpha");
        const group = await hub.store.createConversation("owner", ["alpha", "beta", "gamma"], "AI 剧情协作组", "activity_group", { type: "group" });
        const remote = await hub.crossHostGroups.addMember("owner", group.id, { hostId: "production", botId: "alpha" });
        const topic = await hub.store.createConversation("owner", [], "分镜独立话题", "activity_topic", { parentId: group.id });
        const address = async (conversationId: string, clientMsgId: string, text: string, botId: string) =>
          (await hub.store.sendMessage("owner", { conversationId, clientMsgId, text, mentions: [botId], attachments: [] })).message;
        const script = await address(group.id, "script_prompt", "整理开场分镜脚本", "alpha");
        const failed = await address(group.id, "materials_prompt", "检查素材索引", "beta");
        const topicSource = await address(topic.id, "topic_prompt", "检查本话题的素材", "beta");
        await hub.store.publishBotMessage("alpha", { id: "group_work", conversationId: group.id, replyTo: script.id, status: "streaming", blocks: [{ type: "text", text: "正在整理分镜脚本" }] });
        await hub.store.publishBotMessage("beta", { id: "group_failed", conversationId: group.id, replyTo: failed.id, status: "error", blocks: [{ type: "text", text: "素材索引读取失败" }] });
        await hub.store.acknowledgeDelivery("beta", failed.id, { outcome: "failed" });
        await hub.store.publishBotMessage("gamma", { id: "group_waiting", conversationId: group.id, status: "complete", blocks: [{
          type: "card", title: "需要确认", elements: [{ type: "button", text: "提交", actionId: "askq_submit", value: { cctb_lark: "ask_user_question", action: "form_submit", requestId: "group_choice" } }],
        }] });
        await hub.store.publishBotMessage("beta", { id: "topic_work", conversationId: topic.id, replyTo: topicSource.id, status: "streaming", blocks: [{ type: "text", text: "正在检查本话题的素材" }] });

        const rowRenders = await recordMessageRowRenders(page);
        await page.goto(hub.url);
        await page.getByLabel("主机名称", { exact: true }).fill("创作主机");
        await preparePairing(page, hub);
        await page.getByRole("button", { name: "配对此设备", exact: true }).click();
        await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
        await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
        await waitForClientOnline(page);
        await selectConversation(page, group.title);

        // The actual cross-host flow publishes a delivery receipt on the origin.
        const composer = page.getByRole("textbox", { name: "消息", exact: true });
        const localReply = page.locator('[data-message-id="group_work"]');
        await composer.fill("保留的草稿");
        let actions = localReply;
        if (phone) {
          await holdMessage(page, localReply);
          actions = page.getByRole("dialog", { name: "消息操作", exact: true });
        } else await localReply.hover();
        await expect(actions.getByRole("button", { name: /停止 故事编辑.*在此对话中的任务/ })).toBeVisible();
        await actions.getByRole("button", { name: /^回复 故事编辑/ }).click();
        await expect(composer).toHaveValue("保留的草稿");
        await expect(page.getByRole("button", { name: /让谁回复：故事编辑.*创作主机/ })).toBeVisible();
        await composer.fill(`@${remote.memberKey} 请校对开场场景`);
        await expect(page.getByRole("button", { name: /让谁回复：故事编辑.*制作主机/ })).toBeVisible();
        await page.getByRole("button", { name: "发送消息", exact: true }).click();
        await expect.poll(async () => (await hub.crossHostGroups.getState("owner", group.id, false)).questions[0]?.status).toBe("delivered");
        const inlineReceipt = page.getByRole("list", { name: "远端成员的交付回执", exact: true });
        await expect(inlineReceipt).toContainText("等待远端回复", { timeout: 12_000 });
        await expect(inlineReceipt).toContainText("故事编辑 · 制作主机");
        await expect(inlineReceipt).not.toContainText("创作主机");
        const receiptMessage = await inlineReceipt.evaluate(node => node.closest("[data-message-id]")?.getAttribute("data-message-id"));
        await composer.focus();
        const sampledRows = await page.locator(".virtual-messages > article[data-message-id]").evaluateAll(nodes =>
          nodes.map(node => node.getAttribute("data-message-id")!).sort());
        expect(sampledRows).toEqual(expect.arrayContaining(["group_work", "group_failed", receiptMessage]));
        await rowRenders.start(sampledRows);
        await composer.pressSequentially("draft");
        await expect(composer).toHaveValue("draft");
        const typing = await rowRenders.finish();
        await info.attach("unchanged row renders while typing", { body: JSON.stringify(typing), contentType: "application/json" });
        expect(typing.mounted).toEqual(sampledRows);
        expect(typing.commits).toBeGreaterThanOrEqual(5);
        expect(typing.rendered).toEqual({});
        if (!phone) {
          await composer.fill(`@${remote.memberKey} 待发送`);
          await localReply.hover();
          await expect(localReply.getByRole("button", { name: /^回复 故事编辑/ })).toHaveAttribute("aria-disabled", "true");
        }
        await composer.fill("");
        const inlineQuestion = (await hub.crossHostGroups.getState("owner", group.id, false)).questions[0]!;
        await hub.store.db.run("UPDATE group_remote_questions SET status='uncertain' WHERE id=?", [inlineQuestion.id]);
        await expect(inlineReceipt).toContainText("交付未确认", { timeout: 12_000 });
        await expect(inlineReceipt).toContainText("仍可能收到来自制作主机的回复。");
        await inlineReceipt.getByRole("button", { name: /核对或重试发给 .* 的提问/ }).click();
        await expect(inlineReceipt).toContainText("等待远端回复", { timeout: 12_000 });
        await expect(inlineReceipt).not.toContainText("仍可能收到来自制作主机的回复。");

        const open = page.getByRole("button", { name: /^群组活动 ·/ });
        await expect(open).toHaveAccessibleName("群组活动 · 4 位成员 · 1 个工作中");
        if (process.env.GROUP_ACTIVITY_SCREENSHOTS) {
          await page.screenshot({ animations: "disabled", path: path.join(process.env.GROUP_ACTIVITY_SCREENSHOTS, `group-activity-header-${phone ? "phone" : "desktop"}.png`) });
        }
        await open.click();
        const dialog = page.getByRole("dialog", { name: "群组活动", exact: true });
        const rows = dialog.getByRole("list", { name: "群组成员" }).getByRole("listitem");
        await expect(rows).toHaveCount(4);
        await expect(rows.filter({ hasText: "正在整理分镜脚本" })).toContainText("正在执行");
        await expect(rows.filter({ hasText: "素材审查" })).toContainText("运行失败");
        await expect(rows.filter({ hasText: "项目统筹" })).toContainText("等待回答");
        await expect(rows.filter({ hasText: "制作主机" })).toContainText("等待远端回复");
        const remoteSession = dialog.getByRole("button", { name: /打开 故事编辑.*制作主机.*的成员会话/ });
        await expect(remoteSession).toHaveCount(0);
        await expect(rows.last()).toBeInViewport();
        const remoteQuestion = (await hub.crossHostGroups.getState("owner", group.id, false)).questions[0]!;
        await hub.store.db.run("UPDATE group_remote_questions SET status='uncertain' WHERE id=?", [remoteQuestion.id]);
        const retry = rows.filter({ hasText: "制作主机" }).getByRole("button", { name: /核对或重试发给 .* 的提问/ });
        await expect(retry).toBeVisible({ timeout: 12_000 });
        await retry.click();
        await expect(dialog.getByText("远端提问状态已更新", { exact: true })).toBeVisible();
        await expect(rows.filter({ hasText: "制作主机" })).toContainText("等待远端回复");
        if (process.env.GROUP_ACTIVITY_SCREENSHOTS) {
          await page.screenshot({ animations: "disabled", path: path.join(process.env.GROUP_ACTIVITY_SCREENSHOTS, `group-activity-roster-${phone ? "phone" : "desktop"}.png`) });
        }

        const status = dialog.getByRole("combobox", { name: "按活动状态筛选" });
        await status.selectOption("waiting");
        await expect(rows).toHaveCount(2);
        await dialog.getByRole("combobox", { name: "按成员筛选" }).selectOption(remote.memberKey);
        await expect(rows).toHaveCount(1);
        await expect(rows).toContainText("制作主机");
        await dialog.getByRole("combobox", { name: "按成员筛选" }).selectOption("");
        await status.selectOption("failed");
        await expect(rows).toHaveCount(1);
        await rows.getByRole("button", { name: /跳转到活动消息/ }).click();
        await expect(dialog).toBeHidden();
        await expect(page.locator('[data-message-id="group_failed"]')).toBeInViewport();

        await selectConversation(page, topic.title, group.title);
        await expect(open).toHaveAccessibleName("群组活动 · 4 位成员 · 1 个工作中");
        await open.click();
        await expect(rows.filter({ hasText: "素材审查" })).toContainText("正在检查本话题的素材");
        await expect(dialog).not.toContainText("正在整理分镜脚本");
        await expect(dialog).not.toContainText("等待远端回复");
        await hub.store.publishBotMessage("beta", { id: "topic_work", conversationId: topic.id, status: "complete", blocks: [{ type: "text", text: "素材检查完成" }] });
        await hub.store.acknowledgeDelivery("beta", topicSource.id, { outcome: "completed" });
        await expect(rows.filter({ hasText: "素材审查" })).toContainText("已回复");
        await dialog.getByRole("button", { name: "关闭群组活动" }).click();
        await expect(open).toHaveAccessibleName("群组活动 · 4 位成员 · 0 个工作中");

        await open.click();
        await dialog.getByRole("button", { name: "全群事项", exact: true }).click();
        const work = dialog.getByRole("region", { name: "全群事项", exact: true });
        await expect(work.getByRole("region", { name: "进行中", exact: true })).toContainText("整理开场分镜脚本");
        await expect(work.getByRole("region", { name: "已计划", exact: true })).toContainText("等待远端回复");
        await expect(work.getByRole("region", { name: "已关闭", exact: true })).toContainText("检查素材索引");
        const addressedItem = work.getByRole("button", { name: /请校对开场场景/ });
        await expect(addressedItem.locator("strong")).toHaveText("@故事编辑 请校对开场场景");
        await expect(work).not.toContainText(`@${remote.memberKey}`);
        const ordinaryScreenshots = process.env.GROUP_ORDINARY_WORK_SCREENSHOTS ?? process.env.GROUP_ACTIVITY_SCREENSHOTS;
        if (ordinaryScreenshots) {
          await page.screenshot({ animations: "disabled", path: path.join(ordinaryScreenshots, `group-ordinary-work-items-${phone ? "phone" : "desktop"}.png`) });
        }
        await work.getByRole("combobox", { name: "负责成员" }).selectOption(remote.memberKey);
        await expect(addressedItem).toBeVisible();
        await expect(work).not.toContainText("整理开场分镜脚本");
        const originalMention = `@${remote.memberKey}`;
        const mentionOnly = await hub.store.sendMessage("owner", {
          conversationId: group.id, clientMsgId: "remote_mention_only", text: originalMention,
          mentions: [remote.memberKey], attachments: [],
        });
        expect(mentionOnly.message.blocks).toEqual([{ type: "text", text: originalMention }]);
        await expect(work.locator(".group-work-row strong").getByText("@故事编辑", { exact: true })).toBeVisible({ timeout: 10_000 });
        await work.getByRole("combobox", { name: "负责成员" }).selectOption("local:alpha");
        await work.getByRole("button", { name: /整理开场分镜脚本/ }).click();
        await expect(page.getByRole("heading", { name: group.title, exact: true, level: 1 })).toBeVisible();
        await expect(page.locator(`[data-message-id="${script.id}"]`)).toBeInViewport();

        if (!phone) {
          await clickAppAction(page, "连接另一台主机");
          await page.getByLabel("主机名称", { exact: true }).fill("制作主机");
          await page.getByLabel("Hub 地址", { exact: true }).fill(peer.url);
          await preparePairing(page, peer);
          await page.getByRole("button", { name: "配对此设备", exact: true }).click();
          await peer.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
          await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
          await waitForClientOnline(page);
          await page.locator(`.host-workspace:not([hidden]) .sidebar .conversation-row[data-conversation-id="${group.id}"]`).click();
          await expect(page.getByRole("heading", { name: group.title, exact: true, level: 1 })).toBeVisible();
          const approvalCard = (label: string) => ({
            type: "card" as const, title: label, elements: [{
              type: "button" as const, text: "允许此次", actionId: "allow_once",
              value: { cctb_lark: "approval", decision: "allow_once", requestId: label },
            }],
          });
          await peer.store.publishBotMessage("alpha", { conversationId: remote.sessionId, status: "complete", blocks: [approvalCard("会话内其他工作的审批")] });
          await open.click();
          await expect(remoteSession).toBeVisible();
          await expect(dialog).not.toContainText("成员会话有待处理请求");
          const roomQuestion = (await hub.crossHostGroups.getState("owner", group.id, false)).questions.find(question =>
            question.memberKey === remote.memberKey && question.sourceMessageId !== mentionOnly.message.id)!;
          const delivered = await peer.store.db.get<{ delivered_message_id: string }>(
            "SELECT delivered_message_id FROM group_mail_inbox WHERE request_id=? AND session_id=?", [roomQuestion.requestId, remote.sessionId]);
          await peer.store.publishBotMessage("alpha", { conversationId: remote.sessionId, replyTo: delivered!.delivered_message_id, status: "complete", blocks: [approvalCard("房间请求的审批")] });
          await expect(rows.filter({ hasText: "制作主机" })).toContainText("成员会话有待处理请求", { timeout: 12_000 });
          await expect(dialog).not.toContainText("房间请求的审批");
          await remoteSession.click();
          await expect(page.getByRole("heading", { name: remote.sessionTitle, exact: true, level: 1 })).toBeVisible();
        }
      } finally {
        await page.close();
        await hub.close();
        await peer.close();
        await rm(root, { recursive: true, force: true });
      }
    });
  });
}
