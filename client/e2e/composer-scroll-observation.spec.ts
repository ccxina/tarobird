import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { anchorTop, readingAnchor, settleReadingLayout } from "./fixtures/reading-position.js";

type Frame = { top: number; height: number; viewport: number; draftTop: number; anchorTop?: number };
async function watchScroll(page: Page, rail: Locator, anchorId?: string) {
  await rail.evaluate((node, id) => {
    const draft = document.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    const probe = { frames: [] as Frame[], frame: 0 };
    const sample = () => {
      const anchor = id ? node.querySelector<HTMLElement>('[data-message-id="' + CSS.escape(id) + '"]') : null;
      const anchorTop = anchor ? anchor.getBoundingClientRect().top - node.getBoundingClientRect().top : undefined;
      probe.frames.push({ top: node.scrollTop, height: node.scrollHeight, viewport: node.clientHeight, draftTop: draft.scrollTop, anchorTop });
      probe.frame = requestAnimationFrame(sample);
    };
    Object.assign(window, { composerScrollObservation: probe });
    sample();
  }, anchorId);
  const mark = () => page.evaluate(() => (window as unknown as { composerScrollObservation: { frames: Frame[] } }).composerScrollObservation.frames.length);
  const stop = () => page.evaluate(() => {
    const probe = (window as unknown as { composerScrollObservation: { frames: Frame[]; frame: number } }).composerScrollObservation;
    cancelAnimationFrame(probe.frame);
    return probe.frames;
  });
  return { mark, stop };
}

/** A wrap or virtual measurement can legitimately change the scroll top.
 * Start a new comparison when available viewport or content height changes. */
function stableMotion(frames: Frame[]) {
  let reference = frames[0]!, lastTop = reference.top, direction = 0, reversals = 0, anchorDrift = 0, stablePairs = 0;
  for (const sample of frames.slice(1)) {
    if (sample.viewport !== reference.viewport || sample.height !== reference.height) {
      reference = sample; lastTop = sample.top; direction = 0;
      continue;
    }
    stablePairs++;
    if (sample.anchorTop !== undefined && reference.anchorTop !== undefined) {
      anchorDrift = Math.max(anchorDrift, Math.abs(sample.anchorTop - reference.anchorTop));
    }
    const movement = sample.top - lastTop;
    if (Math.abs(movement) <= 1) continue;
    const next = Math.sign(movement);
    if (direction && direction !== next) reversals++;
    direction = next; lastTop = sample.top;
  }
  return { reversals, anchorDrift, stablePairs };
}

function frameStats(frames: Frame[], endOfInput: number) {
  const tail = frames.slice(-15);
  return {
    frames: frames.length, inputFrames: endOfInput,
    input: stableMotion(frames.slice(0, endOfInput)),
    entire: stableMotion(frames),
    tailSpread: Math.max(...tail.map(f => f.top)) - Math.min(...tail.map(f => f.top)),
    viewportDelta: Math.max(...frames.map(f => f.viewport)) - Math.min(...frames.map(f => f.viewport)),
    draftMaxScroll: Math.max(...frames.map(f => f.draftTop)),
  };
}

test("detects oscillation during typing even when the settled tail is flat", () => {
  const frame = (top: number, viewport = 600, height = 3000, anchorTop = 120): Frame => ({ top, viewport, height, anchorTop, draftTop: 0 });
  const settled = Array.from({ length: 24 }, () => frame(900));
  const oscillating = [frame(900), frame(912, 600, 3000, 108), frame(900), frame(912, 600, 3000, 108), frame(900)];
  expect(frameStats([...oscillating, ...settled], oscillating.length)).toMatchObject({
    input: { reversals: 3, anchorDrift: 12 }, entire: { reversals: 3 }, tailSpread: 0,
  });
  const wrapping = [frame(900), frame(900), frame(912, 588), frame(912, 588), frame(900, 600, 3020), frame(900, 600, 3020)];
  expect(stableMotion(wrapping)).toMatchObject({ reversals: 0, anchorDrift: 0 });
  expect(stableMotion([frame(900), frame(900, 600, 3000, 112)])).toMatchObject({ reversals: 0, anchorDrift: 8 });
});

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
      const nextFrame = () => rail.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
      const phase = async (label: string, input: () => Promise<void>) => {
        const probe = await watchScroll(page, rail, anchor?.id);
        let frames: Frame[];
        let endOfInput: number;
        try {
          await input();
          await nextFrame();
          endOfInput = await probe.mark();
          for (let frame = 0; frame < 24; frame++) await nextFrame();
        } finally { frames = await probe.stop(); }
        const results = frameStats(frames, endOfInput);
        evidence.push({ label, ...results });
        await info.attach(label, { body: JSON.stringify({ endOfInput, frames }), contentType: "application/json" });
        expect(results.inputFrames).toBeGreaterThanOrEqual(3);
        expect(results.input.stablePairs).toBeGreaterThan(0);
        expect(results.entire.reversals).toBe(0);
        expect(results.entire.anchorDrift).toBeLessThan(2);
        expect(results.tailSpread).toBeLessThan(2);
      };

      await draft.focus();
      const typed = ("Type a line that wraps in the composer. ").repeat(12);
      await phase("plain typing and automatic wrap", () => draft.pressSequentially(typed, { delay: 4 }));
      await expect(draft).toHaveValue(typed);
      await phase("manual line breaks", async () => {
        for (let i = 0; i < 9; i++) { await draft.press("Shift+Enter"); await nextFrame(); }
      });
      await expect(draft).toHaveValue(typed + "\n".repeat(9));
      await phase("move the caret and delete newlines", async () => {
        await draft.press("ArrowLeft");
        for (let i = 0; i < 8; i++) { await draft.press("Backspace"); await nextFrame(); }
      });
      const beforeIme = await draft.inputValue();
      const caret = await draft.evaluate((input: HTMLTextAreaElement) => input.selectionStart);
      await phase("Chromium IME preedit and commit", async () => {
        await cdp.send("Input.imeSetComposition", { text: "ni", selectionStart: 2, selectionEnd: 2 });
        await nextFrame();
        await cdp.send("Input.imeSetComposition", { text: "你好", selectionStart: 2, selectionEnd: 2 });
        await nextFrame();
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
