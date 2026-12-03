import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { anchorTop, readingAnchor, settleReadingLayout } from "./fixtures/reading-position.js";

type Frame = { top: number; gap: number; viewport: number; draftTop: number };
async function watchScroll(page: Page, rail: Locator) {
  await rail.evaluate(node => {
    const draft = document.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    const probe = { frames: [] as Frame[], frame: 0 };
    const sample = () => {
      probe.frames.push({ top: node.scrollTop, gap: node.scrollHeight - node.clientHeight - node.scrollTop, viewport: node.clientHeight, draftTop: draft.scrollTop });
      probe.frame = requestAnimationFrame(sample);
    };
    probe.frame = requestAnimationFrame(sample);
    Object.assign(window, { composerScrollObservation: probe });
  });
  return async () => page.evaluate(() => {
    const probe = (window as unknown as { composerScrollObservation: { frames: Frame[]; frame: number } }).composerScrollObservation;
    cancelAnimationFrame(probe.frame);
    return probe.frames;
  });
}

function stableTail(frames: Frame[]) {
  const samples = frames.slice(-15);
  const changes = samples.slice(1).map((sample, index) => sample.top - samples[index]!.top).filter(delta => Math.abs(delta) > 1);
  return {
    frames: frames.length,
    reversals: changes.slice(1).filter((delta, index) => Math.sign(delta) !== Math.sign(changes[index]!)).length,
    scrollSpread: Math.max(...samples.map(f => f.top)) - Math.min(...samples.map(f => f.top)),
    viewportDelta: Math.max(...frames.map(f => f.viewport)) - Math.min(...frames.map(f => f.viewport)),
    draftMaxScroll: Math.max(...frames.map(f => f.draftTop)),
  };
}

test.use({ serviceWorkers: "block", viewport: { width: 1150, height: 780 } });

for (const position of ["bottom", "reading"] as const) {
  test("composer typing keeps the chat stable at " + position, async ({ page, browserName }, info) => {
    test.skip(browserName !== "chromium", "Chromium CDP composition is required");
    const root = await mkdtemp(path.join(os.tmpdir(), "composer-scroll-"));
    const hub = await HubServer.start({ stateDir: root, clientDir: process.env.TAROBIRD_COMPOSER_SCROLL_CLIENT_DIR ?? path.resolve("dist") });
    try {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('fixture','Fixture Bot','fixture')");
      const conversation = await hub.store.createConversation("owner", ["fixture"], "Composer scroll fixture", "fixture");
      for (let i = 0; i < 90; i++) {
        const text = "Synthetic history " + i + "\n\n" + "A stable message occupies space in the conversation. ".repeat(12);
        await hub.store.publishBotMessage("fixture", { conversationId: conversation.id, blocks: [{ type: "text", text }], status: "complete" });
      }

      await page.goto(hub.url);
      await preparePairing(page, hub);
      await page.getByRole("button", { name: "配对此设备", exact: true }).click();
      await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
      await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
      await waitForClientOnline(page);
      await showDisconnectedBots(page);
      await selectConversation(page, conversation.title);
      const rail = page.locator(".message-scroll:visible");
      const draft = page.getByRole("textbox", { name: "消息", exact: true });
      await expect(rail.locator("[data-message-id]").first()).toBeAttached();
      await settleReadingLayout(rail);
      expect(await rail.evaluate(node => node.scrollHeight - node.clientHeight)).toBeGreaterThan(1500);
      const box = (await rail.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, position === "bottom" ? 10000 : -850);
      await settleReadingLayout(rail);
      let anchor: Awaited<ReturnType<typeof readingAnchor>> | undefined;
      if (position === "reading") anchor = await readingAnchor(rail);

      const cdp = await page.context().newCDPSession(page);
      const evidence: Record<string, unknown>[] = [];
      const phase = async (label: string, input: () => Promise<void>) => {
        const read = await watchScroll(page, rail);
        await input();
        await rail.evaluate(async () => {
          for (let frame = 0; frame < 24; frame++) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        });
        const results = stableTail(await read());
        evidence.push({ label, ...results });
        expect(results.frames).toBeGreaterThanOrEqual(15);
        expect(results.reversals).toBe(0);
        expect(results.scrollSpread).toBeLessThan(2);
      };

      await draft.focus();
      const typed = ("Type a line that wraps in the composer. ").repeat(12);
      await phase("plain typing and automatic wrap", () => draft.pressSequentially(typed));
      await expect(draft).toHaveValue(typed);
      await phase("manual line breaks", async () => {
        for (let i = 0; i < 9; i++) await draft.press("Shift+Enter");
      });
      await expect(draft).toHaveValue(typed + "\n".repeat(9));
      await phase("move the caret and delete newlines", async () => {
        await draft.press("ArrowLeft");
        for (let i = 0; i < 8; i++) await draft.press("Backspace");
      });
      const beforeIme = await draft.inputValue();
      const caret = await draft.evaluate((input: HTMLTextAreaElement) => input.selectionStart);
      await phase("Chromium IME preedit and commit", async () => {
        await cdp.send("Input.imeSetComposition", { text: "ni", selectionStart: 2, selectionEnd: 2 });
        await cdp.send("Input.imeSetComposition", { text: "你好", selectionStart: 2, selectionEnd: 2 });
        await cdp.send("Input.insertText", { text: "你好" });
      });
      await cdp.detach();
      await expect(draft).toBeFocused();
      await expect(draft).toHaveValue(beforeIme.slice(0, caret) + "你好" + beforeIme.slice(caret));
      expect(await draft.evaluate((input: HTMLTextAreaElement) => input.selectionStart)).toBe(caret + 2);

      const gap = () => rail.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop);
      let anchorDelta: number | undefined;
      if (anchor) {
        anchorDelta = (await anchorTop(rail, anchor.id)) - anchor.top;
        expect(Math.abs(anchorDelta)).toBeLessThan(2);
      } else await expect.poll(gap).toBeLessThan(32);

      const stream = await hub.store.publishBotMessage("fixture", { conversationId: conversation.id, blocks: [{ type: "text", text: "Synthetic stream start" }], status: "streaming" });
      for (let i = 0; i < 5; i++) {
        const text = "Synthetic stream update\n\n" + "New reply text continues below. ".repeat((i + 1) * 10);
        await hub.store.publishBotMessage("fixture", { id: stream.id, conversationId: conversation.id, blocks: [{ type: "text", text }], status: i === 4 ? "complete" : "streaming" });
        await page.waitForTimeout(100);
      }
      if (anchor) expect(Math.abs((await anchorTop(rail, anchor.id)) - anchor.top)).toBeLessThan(2);
      else {
        await expect(rail.getByText(/Synthetic stream update/)).toBeVisible();
        await expect.poll(gap).toBeLessThan(32);
      }
      await expect(draft).toBeFocused();
      const report = { position, anchorDelta, finalGap: await gap(), phases: evidence, caret: caret + 2 };
      await info.attach("composer-scroll", { body: JSON.stringify(report), contentType: "application/json" });
      console.log(JSON.stringify(report));
    } finally {
      await page.close();
      await hub.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
}
