import { expect, test, type Locator } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { openSettings, closeSettings } from "./fixtures/settings.js";

const sample = [
  "# 检查连接", "保留 **原来的连接**，打开 [使用指南](https://example.test/help)，对照 `retry.ts:42` 和 [项目文档](docs/README.md)，运行 `npm test`。",
  "~~~ts\nconst delay = 3000;\nfunction retry() { return 'video'; }\n~~~",
].join("\n\n");

const colors = (root: Locator, selectors: string[]) => root.evaluate((el, selectors) =>
  selectors.map(selector => getComputedStyle(el.querySelector(selector)!).color), selectors);

for (const width of [320, 1360]) test(`reply colors preview, update in place and persist at ${width}px`, async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width, height: 850 });
  const root = await mkdtemp(path.join(os.tmpdir(), "reply-colors-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await hub.profile.update({ name: "Demo Host", revision: (await hub.profile.read()).revision });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','配色助手','fixture')");
    const chat = await hub.store.createConversation("owner", ["alpha"], "回复外观", "colors");
    const own = (await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "request", text: "`retry.ts:42` 与 `npm test`", attachments: [] })).message;
    const bot = await hub.store.publishBotMessage("alpha", { conversationId: chat.id, blocks: [{ type: "text", text: sample }], status: "complete" });
    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await showDisconnectedBots(page);
    await waitForClientOnline(page);
    const selector = page.getByLabel("回复配色", { exact: true });
    const preview = page.locator(".reply-colors-sample");
    const reply = page.locator(`[data-message-id="${bot.id}"] .markdown.reply-prose`);
    const user = page.locator(`[data-message-id="${own.id}"] .markdown`);
    const parts = ["a", "code.reply-file", "p > code:not(.reply-file)", ".hljs-keyword", ".hljs-number", ".hljs-string"];
    await openSettings(page);
    await expect(selector).toHaveValue("simple");
    await expect(selector.locator("option")).toHaveText(["不分色", "简洁（默认）", "莫奈日出", "白桃汽水", "流光蓝"]);
    for (const theme of ["light", "dark"]) {
      await page.locator("#theme").selectOption(theme);
      const schemes = new Set<string>();
      let previous: unknown;
      for (const choice of ["simple", "plain", "sunrise", "peach", "luminous"]) {
        await selector.selectOption(choice);
        await expect(page.locator("html")).toHaveAttribute("data-reply-colors", choice);
        await expect(preview).toBeVisible();
        expect(await preview.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        const swatches = await colors(preview, [".reply-sample-link", ".reply-sample-file", ".reply-sample-code"]);
        await closeSettings(page);
        await selectConversation(page, chat.title);
        await expect(reply.locator(".hljs-string")).toBeVisible();
        await expect(reply.locator("a")).toHaveAttribute("href", "https://example.test/help");
        await expect(reply.locator("a")).toHaveCSS("text-decoration-line", "underline");
        await expect(reply.locator("span.reply-file")).toHaveText("项目文档");
        await expect(reply.locator("span.reply-file")).toHaveCSS("color", swatches[1]!);
        await expect(reply.locator("h1")).toHaveCSS("font-size", "14px");
        await expect(user.locator("code").first()).toBeVisible();
        const current = await colors(reply, parts);
        expect(current.slice(0, 3)).toEqual(swatches);
        expect(new Set(swatches).size).toBe(choice === "plain" ? 1 : choice === "simple" ? 2 : 3);
        if (choice === "plain") expect(new Set(current).size).toBe(1);
        schemes.add(swatches.join("/"));
        const stable = {
          bubble: await colors(user, ["p", "code"]),
          heading: await colors(reply, ["h1", "p", "strong"]),
          text: await reply.textContent(),
          height: await reply.evaluate(el => el.offsetHeight),
        };
        if (previous) expect(stable).toEqual(previous);
        previous = stable;
        await openSettings(page);
        await expect(selector).toHaveValue(choice);
      }
      expect(schemes.size).toBe(5);
    }
    await page.reload();
    await waitForClientOnline(page);
    await openSettings(page);
    await expect(selector).toHaveValue("luminous");
    await expect(page.locator("#theme")).toHaveValue("dark");
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
