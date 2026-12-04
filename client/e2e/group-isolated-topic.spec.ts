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
    test("creates isolated sessions from the normal topic entry and recovers a lost room receipt", async ({ page }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "group-isolated-topic-"));
      const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
      try {
        await hub.profile.update({ name: "创作主机", revision: (await hub.profile.read()).revision });
        await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','故事编辑','fixture',1),('beta','素材审查','fixture',1)");
        const group = await hub.store.createConversation("owner", ["alpha", "beta"], "AI 剧情协作组", "group", { type: "group" });
        const url = `**/api/groups/${group.id}/rooms?requestId=*`;
        const attempts: Array<{ id: string | null; title: string }> = [];
        await page.route(url, async route => {
          const request = route.request();
          attempts.push({ id: new URL(request.url()).searchParams.get("requestId"), title: request.postDataJSON().title });
          if (attempts.length === 1) {
            const response = await route.fetch();
            expect(response.status()).toBe(201);
            await route.abort("failed");
          } else await route.continue();
        });
        await page.goto(hub.url);
        await page.getByLabel("主机名称", { exact: true }).fill("创作主机");
        await preparePairing(page, hub);
        await page.getByRole("button", { name: "配对此设备", exact: true }).click();
        await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
        await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
        const open = async () => {
          await waitForClientOnline(page);
          await selectConversation(page, group.title);
          if (phone) await page.locator(".topic-create").click();
          else {
            await page.locator(".header-topic").click();
            await page.getByRole("dialog", { name: "群内话题", exact: true }).getByRole("button", { name: "新建话题", exact: true }).click();
          }
        };
        const dialog = page.getByRole("dialog", { name: "新建话题", exact: true });
        const title = dialog.getByRole("textbox", { name: "话题名称（可选）" });
        const bindings = (roomId: string) => hub.store.db.all<{ bot_id: string; session_id: string }>(
          "SELECT bot_id, session_id FROM group_session_members WHERE conversation_id=? ORDER BY bot_id", [roomId]);
        const topics = () => hub.store.db.all<{ id: string; title: string }>(
          "SELECT id, title FROM conversations WHERE parent_id=? ORDER BY created_at", [group.id]);

        await open();
        await expect(dialog.getByRole("radio", { name: "沿用群组会话", exact: true })).toBeChecked();
        await dialog.getByRole("radio", { name: "为每位 Bot 新建会话", exact: true }).check();
        await title.fill("分镜专项");
        if (process.env.GROUP_ACTIVITY_SCREENSHOTS) {
          await page.screenshot({ animations: "disabled", path: path.join(process.env.GROUP_ACTIVITY_SCREENSHOTS, `group-isolated-topic-${phone ? "phone" : "desktop"}.png`) });
        }
        await dialog.getByRole("button", { name: "创建话题", exact: true }).click();
        await expect(dialog.getByRole("alert")).toContainText("重试会继续同一次创建");
        await expect(title).toBeDisabled();
        const [committed] = await topics();
        expect(committed?.title).toBe("分镜专项");
        const allocated = await bindings(committed!.id);
        expect(allocated.map(item => item.bot_id)).toEqual(["alpha", "beta"]);
        expect(new Set(allocated.map(item => item.session_id)).size).toBe(2);
        expect(await bindings(group.id)).toEqual([]);

        await page.reload();
        await open();
        await expect(title).toHaveValue("分镜专项");
        await expect(dialog.getByRole("radio", { name: "为每位 Bot 新建会话", exact: true })).toBeChecked();
        await dialog.getByRole("button", { name: "重试创建", exact: true }).click();
        await expect(page.getByRole("heading", { name: "分镜专项", level: 1, exact: true })).toBeVisible();
        expect(attempts).toHaveLength(2);
        expect(attempts[0]!.id).toMatch(/^[\w-]+$/);
        expect(attempts[1]).toEqual(attempts[0]);
        expect(await topics()).toEqual([committed]);
        expect(await bindings(committed!.id)).toEqual(allocated);

        const storySession = await hub.store.db.get<{ title: string }>("SELECT title FROM conversations WHERE id=?", [allocated[0]!.session_id]);
        await page.getByRole("button", { name: /^群组活动 ·/ }).click();
        const roster = page.getByRole("dialog", { name: "群组活动", exact: true });
        await roster.getByRole("button", { name: "打开 故事编辑 的成员会话", exact: true }).click();
        await expect(page.getByRole("heading", { name: storySession!.title, level: 1, exact: true })).toBeVisible();

        await open();
        await expect(dialog.getByRole("radio", { name: "沿用群组会话", exact: true })).toBeChecked();
        await title.fill("日常补充");
        await dialog.getByRole("button", { name: "创建话题", exact: true }).click();
        await expect(page.getByRole("heading", { name: "日常补充", level: 1, exact: true })).toBeVisible();
        const records = await topics();
        expect(records.map(record => record.title)).toEqual(["分镜专项", "日常补充"]);
        expect(await bindings(records[1]!.id)).toEqual([]);
        expect(attempts).toHaveLength(2);
      } finally {
        await page.close();
        await hub.close();
        await rm(root, { recursive: true, force: true });
      }
    });
  });
}
