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
        const earlier = await approval(topic.id, "确认查看发布日志");
        await approval(outside.id, "私聊审批");
        await hub.store.db.run(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<128)
          INSERT INTO messages(id,conversation_id,author_id,author_type,blocks_json,status,version,created_at)
          SELECT printf('disabled_%03d',n),?,'lead','bot',?,'complete',1,? FROM rows`,
        [topic.id, JSON.stringify([{ type: "card", elements: [{ type: "column", disabled: true, children: [{
          type: "button", text: "不应显示", actionId: "disabled", value: { cctb_lark: "approval", requestId: "fixture", decision: "allow_once" },
        }] }] }]), earlier.createdAt - 1]);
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
        await selectConversation(page, group.title);
        const requests = page.getByRole("button", { name: "群组待处理请求", exact: true });
        const dock = page.getByRole("dialog", { name: "群组待处理请求", exact: true });
        const findOldApproval = async () => {
          await requests.click();
          for (const number of [1, 2]) {
            await expect(dock.getByText(`第 ${number} 页`, { exact: true })).toBeVisible();
            await expect(dock.getByText("本页没有待处理的群组请求", { exact: true })).toBeVisible();
            await dock.getByRole("button", { name: "下一页", exact: true }).click();
          }
        };
        await findOldApproval();
        await expect(dock).toContainText(topic.title);
        await expect(dock).toContainText("确认查看发布日志");
        await expect(dock).not.toContainText("私聊审批");

        await dock.getByRole("button", { name: "打开事项来源", exact: true }).click();
        await expect(page.getByRole("heading", { name: topic.title, exact: true, level: 1 })).toBeVisible();
        await expect(page.locator(`[data-message-id="${earlier.id}"]`)).toBeInViewport();
        await findOldApproval();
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
  });
}
