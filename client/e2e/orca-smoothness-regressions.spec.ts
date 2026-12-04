import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { createServer } from "./fixtures/vite.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { showDisconnectedBots, waitForClientOnline, selectConversation } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });

test("message headers preserve duplicate-bot disambiguation suffixes and deleted-bot labels", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "orca-bot-labels-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    const botA = "bot_dup_aaa111";
    const botB = "bot_dup_bbb222";
    const botDel = "bot_old_ccc333";
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,online) VALUES(?,'研究助手','f',1),(?,'研究助手','f',1),(?,'旧助手','f',1)",
      [botA, botB, botDel],
    );
    const group = await hub.store.createConversation("owner", [botA, botB, botDel], "同名与已删群", "dup-group");
    await hub.store.publishBotMessage(botA, { conversationId: group.id, blocks: [{ type: "text", text: "来自一号" }], status: "complete" });
    await hub.store.publishBotMessage(botB, { conversationId: group.id, blocks: [{ type: "text", text: "来自二号" }], status: "complete" });
    await hub.store.publishBotMessage(botDel, { conversationId: group.id, blocks: [{ type: "text", text: "来自旧助手" }], status: "complete" });
    await hub.store.db.run("UPDATE bots SET deleted_at=?, online=0 WHERE id=?", [Date.now(), botDel]);

    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page);
    await showDisconnectedBots(page);

    await selectConversation(page, group.title);
    await expect(page.locator(".message-meta strong")).toHaveCount(3);
    const headers = await page.locator(".message-meta strong").allTextContents();
    expect(headers).toEqual([
      "研究助手 · aaa111",
      "研究助手 · bbb222",
      "旧助手（已删除）",
    ]);
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("global-event-hub honors preventDefault() on active touchstart and passive-to-active upgraded wheel listeners", async ({ page }) => {
  const server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  try {
    await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/stream.html");
    const result = await page.evaluate(async () => {
      const modulePath = "/src/global-event-hub.ts";
      const mod = await import(/* @vite-ignore */ modulePath) as typeof import("../src/global-event-hub.js");

      const offWheelPassive = mod.addGlobalListener(window, "wheel", () => {}, { capture: true, passive: true });
      const offWheelActive = mod.addGlobalListener(window, "wheel", (event) => {
        event.preventDefault();
      }, { capture: true, passive: false });
      const wheelEvent = new WheelEvent("wheel", { cancelable: true, bubbles: true, deltaY: 10 });
      window.dispatchEvent(wheelEvent);

      const offTouchActive = mod.addGlobalListener(document, "touchstart", (event) => {
        event.preventDefault();
      }, { passive: false });
      const touchEvent = new Event("touchstart", { cancelable: true, bubbles: true });
      document.dispatchEvent(touchEvent);

      offWheelActive();
      // After downgrading back to passive, calling preventDefault in the remaining passive listener is ignored.
      const offWheelPassivePrevent = mod.addGlobalListener(window, "wheel", (event) => {
        event.preventDefault();
      }, { capture: true, passive: true });
      const passiveWheelEvent = new WheelEvent("wheel", { cancelable: true, bubbles: true, deltaY: 10 });
      window.dispatchEvent(passiveWheelEvent);

      offWheelPassive();
      offWheelPassivePrevent();
      offTouchActive();

      return {
        wheelPrevented: wheelEvent.defaultPrevented,
        touchPrevented: touchEvent.defaultPrevented,
        downgradedWheelPrevented: passiveWheelEvent.defaultPrevented,
      };
    });

    expect(result).toEqual({
      wheelPrevented: true,
      touchPrevented: true,
      downgradedWheelPrevented: false,
    });
  } finally {
    await server.close();
  }
});

test("mixed global wheel listeners preserve native passive behavior and listener order", async ({ page }) => {
  const server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  try {
    await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/stream.html");
    const result = await page.evaluate(async () => {
      const modulePath = "/src/global-event-hub.ts";
      const { addGlobalListener, getGlobalListenerStats } = await import(/* @vite-ignore */ modulePath) as typeof import("../src/global-event-hub.js");
      const calls: string[] = [];
      const withoutActiveCancel = new WheelEvent("wheel", { cancelable: true });
      const withActiveCancel = new WheelEvent("wheel", { cancelable: true });
      const cleanup = [
        addGlobalListener(window, "wheel", (event) => {
          calls.push(`active:${event.defaultPrevented}`);
          if (event === withActiveCancel) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        }, { capture: true }),
        addGlobalListener(window, "wheel", event => {
          Event.prototype.preventDefault.call(event);
          event.returnValue = false;
          calls.push(`first:${event.defaultPrevented}`);
        }, { capture: true, passive: true, first: true }),
        addGlobalListener(window, "wheel", event => {
          event.preventDefault();
          calls.push(`last:${event.defaultPrevented}`);
        }, { capture: true, passive: true }),
      ];
      const nativeCount = getGlobalListenerStats(window).nativeCount;
      const first = window.dispatchEvent(withoutActiveCancel), second = window.dispatchEvent(withActiveCancel);
      cleanup.forEach(off => off());
      return { calls, first, second, nativeCount, after: getGlobalListenerStats(window).nativeCount };
    });
    expect(result).toEqual({
      calls: ["first:false", "active:false", "last:false", "first:false", "active:false"],
      first: true, second: false, nativeCount: 3, after: 0,
    });
  } finally { await server.close(); }
});

for (const timing of ["synchronous", "microtask"] as const) {
  test(`trusted global wheel keeps later groups with ${timing} removal`, async ({ page }) => {
    const server = await createServer({ server: { port: 0, host: "127.0.0.1" } });
    await server.listen();
    try {
      await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/stream.html");
      const calls = await page.evaluateHandle(async timing => {
        const modulePath = "/src/global-event-hub.ts";
        const { addGlobalListener } = await import(/* @vite-ignore */ modulePath) as typeof import("../src/global-event-hub.js");
        const calls: string[] = [];
        const offFirst = addGlobalListener(window, "wheel", event => {
          event.preventDefault();
          calls.push(`first:${event.isTrusted}:${event.defaultPrevented}`);
          if (timing === "synchronous") offFirst();
          queueMicrotask(() => {
            if (timing === "microtask") offFirst();
            offRemoved();
            addGlobalListener(window, "wheel", next => {
              calls.push(`new:${next.isTrusted}:${next.defaultPrevented}`);
              next.preventDefault();
              next.stopImmediatePropagation();
            }, { capture: true, first: true });
          });
        }, { capture: true, passive: true });
        const offRemoved = addGlobalListener(window, "wheel", () => { calls.push("removed"); }, { capture: true });
        addGlobalListener(window, "wheel", event => {
          event.preventDefault();
          calls.push(`active:${event.isTrusted}:${event.defaultPrevented}`);
        }, { capture: true });
        addGlobalListener(window, "wheel", event => {
          calls.push(`last:${event.isTrusted}:${event.defaultPrevented}`);
        }, { capture: true, passive: true });
        return calls;
      }, timing);
      await page.mouse.move(100, 100);
      await page.mouse.wheel(0, 70);
      await expect.poll(() => calls.jsonValue()).toEqual(["first:true:false", "active:true:true", "last:true:true"]);
      await page.mouse.wheel(0, 70);
      await expect.poll(() => calls.jsonValue()).toEqual(["first:true:false", "active:true:true", "last:true:true", "new:true:false"]);
    } finally { await server.close(); }
  });
}
