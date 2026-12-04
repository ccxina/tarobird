import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";

for (const phone of [false, true]) {
  test.describe(phone ? "phone viewport" : "desktop", () => {
    test.use({ serviceWorkers: "block", ...(phone ? { viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true } : {}) });
    test("shows live per-member activity, scopes it to the current topic and locates its source", async ({ page }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "group-member-activity-"));
      const hub = await HubServer.start({ stateDir: path.join(root, "owner"), clientDir: path.resolve("dist") });
      const peer = await HubServer.start({ stateDir: path.join(root, "peer"), origins: [hub.url] });
      try {
        await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','故事编辑','fixture',1),('beta','素材审查','fixture',1),('gamma','项目统筹','fixture',1)");
        await peer.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','故事编辑','fixture',1)");
        await peer.profile.update({ name: "制作主机", revision: (await peer.profile.read()).revision });
        hub.crossHostGroups.registerPeer({ hostId: "production", hostName: "制作主机", publicKey: peer.auth.publicKey, url: peer.url });
        peer.crossHostGroups.registerPeer({ hostId: "owner_peer", hostName: "协作主机", publicKey: hub.auth.publicKey, url: hub.url });
        await peer.crossHostGroups.grantPeerBot(hub.auth.publicKey, "alpha");
        const group = await hub.store.createConversation("owner", ["alpha", "beta", "gamma"], "AI 剧情协作组", "activity_group", { type: "group" });
        const remote = await hub.crossHostGroups.addMember("owner", group.id, { hostId: "production", botId: "alpha" });
        const topic = await hub.store.createConversation("owner", [], "分镜独立话题", "activity_topic", { parentId: group.id });
        await hub.store.publishBotMessage("alpha", { id: "group_work", conversationId: group.id, status: "streaming", blocks: [{ type: "text", text: "正在整理分镜脚本" }] });
        await hub.store.publishBotMessage("beta", { id: "group_failed", conversationId: group.id, status: "error", blocks: [{ type: "text", text: "素材索引读取失败" }] });
        await hub.store.publishBotMessage("gamma", { id: "group_waiting", conversationId: group.id, status: "complete", blocks: [{
          type: "card", title: "需要确认", elements: [{ type: "button", text: "提交", actionId: "askq_submit", value: { cctb_lark: "ask_user_question", action: "form_submit", requestId: "group_choice" } }],
        }] });
        await hub.store.publishBotMessage("beta", { id: "topic_work", conversationId: topic.id, status: "streaming", blocks: [{ type: "text", text: "正在检查本话题的素材" }] });

        await page.goto(hub.url);
        await preparePairing(page, hub);
        await page.getByRole("button", { name: "配对此设备", exact: true }).click();
        await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
        await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
        await waitForClientOnline(page);
        await selectConversation(page, group.title);

        // The actual cross-host flow publishes a delivery receipt on the origin.
        const composer = page.getByRole("textbox", { name: "消息", exact: true });
        await composer.fill(`@${remote.memberKey} 请校对开场场景`);
        await page.getByRole("button", { name: "发送消息", exact: true }).click();
        await expect.poll(async () => (await hub.crossHostGroups.getState("owner", group.id, false)).questions[0]?.status).toBe("delivered");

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
        await expect(rows.filter({ hasText: "素材审查" })).toContainText("已回复");
        await dialog.getByRole("button", { name: "关闭群组活动" }).click();
        await expect(open).toHaveAccessibleName("群组活动 · 4 位成员 · 0 个工作中");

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
          await open.click();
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
