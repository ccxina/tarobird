import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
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
        await create("script", unrelated.id, "unrelated", "另一个项目的工单");
        await hub.store.db.run("UPDATE dispatch_tickets SET status='working' WHERE id=?", [active.id]);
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
  });
}
