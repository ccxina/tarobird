import { expect, test } from "@playwright/test";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { openWorkspacePage } from "./fixtures/mobile.js";
import { openStartPage } from "./fixtures/side-panel.js";

test("desktop plugin tabs keep separate guest sessions when switching conversations", async ({ page }, info) => {
  const hub = await HubServer.start({ stateDir: info.outputPath("hub"), clientDir: path.resolve("dist") });
  try {
    await hub.profile.update({ name: "会话测试主机", revision: 0 });
    const ids = new Map<string, string>();
    for (const id of ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"]) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES(?,?,?,1)", [id, id, "fixture"]);
      const chat = await hub.store.createConversation("owner", [id], "测试 " + id, "plugin-" + id);
      ids.set(id, chat.id);
    }
    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    const select = async (id: string) => {
      await page.locator(`.conversation-row[data-conversation-id="${ids.get(id)}"]`).filter({ visible: true }).click();
      await expect(page.getByRole("heading", { name: "测试 " + id, level: 1 })).toBeVisible();
    };
    const open = async () => {
      const start = await openStartPage(page);
      await start.getByRole("button", { name: "速记面板", exact: true }).click();
    };
    await select("alpha");
    await openWorkspacePage(page, "插件市场");
    const modal = page.locator(".settings-content > section:not([hidden]):has(> .plugins-view)");
    const card = modal.locator('[data-plugin-id="tarobird.quick-scratchpad"]').first();
    await card.getByRole("button", { name: "安装", exact: true }).click();
    await modal.getByRole("button", { name: "确认并安装" }).click();
    await expect(card.getByRole("button", { name: "打开", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await open();
    const shown = page.locator("aside.plugin-side-panel").filter({ visible: true });
    const pad = shown.frameLocator(".plugin-sandbox-frame").frameLocator("iframe").locator("#pad");
    await pad.fill("alpha draft");
    // Only the live guest can retain this marker. A restored storage value
    // alone would not catch a lost game, upload, or in-flight Bot turn.
    await pad.evaluate(el => { el.dataset.session = "first"; });
    await page.getByRole("button", { name: "打开 ADHD 模式", exact: true }).click();
    await expect(shown).toHaveCount(0);
    await page.locator(".adhd-exit").click();
    await expect(pad).toHaveAttribute("data-session", "first");
    await page.setViewportSize({ width: 700, height: 790 });
    await expect(shown).toHaveCount(0);
    await page.setViewportSize({ width: 1360, height: 800 });
    await expect(pad).toHaveAttribute("data-session", "first");
    await select("beta");
    await expect(shown).toHaveCount(0);
    const hiddenPanel = page.locator("aside.plugin-side-panel[hidden][inert]");
    await expect(hiddenPanel).toHaveCount(1);
    const hiddenPad = hiddenPanel.frameLocator(".plugin-sandbox-frame").frameLocator("iframe").locator("#pad");
    await expect.poll(() => hiddenPad.evaluate(() => document.hidden)).toBe(true);
    const denied = await hiddenPad.evaluate(() => new Promise<string>(resolve => {
      const id = "hidden_copy";
      const result = (event: MessageEvent) => {
        if (event.source !== window.parent || event.data?.id !== id) return;
        window.removeEventListener("message", result);
        resolve(event.data.error);
      };
      window.addEventListener("message", result);
      window.parent.postMessage({ protocol: "tarobird.plugin.v1", id, method: "clipboard.write", text: "inactive" }, "*");
    }));
    expect(denied).toBe("user_consent_required");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await select("alpha");
    await expect(pad).toHaveAttribute("data-session", "first");
    await select("beta");
    await open();
    await expect(pad).toBeVisible();
    await expect(pad).not.toHaveAttribute("data-session", "first");
    await pad.evaluate(el => { el.dataset.session = "second"; });
    await select("alpha");
    await expect(pad).toHaveAttribute("data-session", "first");
    await select("beta");
    await expect(pad).toHaveAttribute("data-session", "second");
    await shown.getByRole("button", { name: "关闭插件面板", exact: true }).click();
    await expect(shown).toHaveCount(0);
    await expect(page.locator(".plugin-side-panel .plugin-sandbox-frame")).toHaveCount(1);
    await select("alpha");
    await expect(pad).toHaveAttribute("data-session", "first");
    // Five live guests at most. Use a different draft in every conversation
    // so reading only the shared device storage cannot pass the restore check.
    for (const id of ["beta", "gamma", "delta", "epsilon", "zeta"]) {
      await select(id);
      await open();
      await expect(pad).toBeVisible();
      await pad.fill(id + " draft");
    }
    const guests = page.locator(".plugin-side-panel .plugin-sandbox-frame");
    await expect(guests).toHaveCount(5);
    await select("alpha");
    await expect(pad).toHaveValue("alpha draft");
    await expect(pad).not.toHaveAttribute("data-session", "first");
    await expect(guests).toHaveCount(5);
    await select("beta");
    await expect(pad).toHaveValue("beta draft");
    await select("zeta");
    await expect(pad).toHaveValue("zeta draft");
  } finally {
    await page.close();
    await hub.close();
  }
});
