import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Page } from "@playwright/test";
import { EngineSteeringRejectedError } from "../../src/codex/adapter.js";
import { holdMessage } from "./fixtures/message-actions.js";
import { enterMobileChat, mobileHome } from "./fixtures/mobile.js";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { attachGateway } from "../../src/gateway/service.js";
import type { GatewayChannel } from "../../src/gateway/channel.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import type { CoreBridgeLike } from "../../src/core/types.js";

async function pair(page: Page, hub: HubServer) {
  await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await expect((page.viewportSize()?.width ?? 1360) <=760 ? mobileHome(page) : page.locator(".connection-pill.online")).toBeAttached();
}
async function select(page: Page, title: string) {
  const menu = page.getByRole("button", { name: "打开会话列表", exact: true }); if (await menu.isVisible()) await menu.click();
  if ((page.viewportSize()?.width ?? 1360) <=760) { await enterMobileChat(page, title); return; }
  const row = page.locator(".conversation-row").filter({ has: page.getByText(title, { exact: true }) });
  if (!await row.count()) { await page.getByRole("button", { name: `打开 ${title.startsWith("引导") ? "codex" : title.startsWith("agy") ? "antigravity" : title.split(" ")[0]}`, exact: true }).click(); await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible(); return; }
  await row.click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
}

test("explicit steering and ordinary queueing have distinct cross-device receipts and engine capability checks", async ({ browser }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "client-steering-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  const desktopContext = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const desktop = await desktopContext.newPage(), phone = await phoneContext.newPage();
  const gateways: GatewayChannel[] = [], errors: string[] = [];
  for (const page of [desktop, phone]) {
    page.on("pageerror", (error) => errors.push(error.message));
    if (process.env.TAROBOT_QUEUE_LEGACY_SIGNALS === "1") await page.addInitScript(() => { Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true }); });
  }
  const runtime = createCoreServiceRuntime(), calls: string[] = [], steers: string[] = [];
  let rejectQueuedSteer = false;
  let release: (() => void) | undefined, captured: Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0] | undefined;
  try {
    for (const [id, engine] of [["alpha", "codex"], ["claude", "claude"], ["kimi", "kimi"], ["agy", "antigravity"]] as const) {
      const secret = randomBytes(32).toString("base64url"), stateDir = path.join(root, id); await mkdir(stateDir);
      await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine, locale: "zh", steerEnabled: true }));
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [id, engine, hashSecret(secret)]);
      gateways.push(await attachGateway({ stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", secret, botId: id, engine, runtime: id === "alpha" ? runtime : createCoreServiceRuntime(),
        bridge: { supportsSteering: () => id === "alpha", steerActiveTurn: async (input) => {
          expect(input.isCurrentTurn?.()).toBe(true);
          if (rejectQueuedSteer) throw new EngineSteeringRejectedError("queued");
          steers.push(input.text);
          await captured?.onEngineEvent?.({ type: "assistant_text", text: "正在按补充要求调整", delta: true }); return true;
        }, handleAuthorizedMessage: async (input) => {
          calls.push(input.text);
          if (input.text.includes("先做调研")) {
            captured = input; await input.onEngineEvent?.({ type: "assistant_text", text: "正在调研", delta: true });
            await new Promise<void>((resolve) => { release = resolve; input.abortSignal?.addEventListener("abort", resolve, { once: true }); });
            return { text: "调研已完成" };
          }
          return { text: "排队任务完成" };
        } } }));
    }
    const chat = await hub.store.createConversation("owner", ["alpha"], "引导与排队", "direct");
    for (const id of ["claude", "kimi", "agy"]) await hub.store.createConversation("owner", [id], `${id} 能力检查`, `capability_${id}`);
    for (const page of [desktop, phone]) { await pair(page, hub); await select(page, chat.title); }
    const text = (page: Page) => page.getByRole("textbox", { name: "消息", exact: true });
    const send = (page: Page) => page.getByRole("button", { name: "发送消息", exact: true }).click();
    const steer = async (page: Page) => {
      const button = page.getByRole("button", { name: "引导当前任务", exact: true });
      if (!await button.isVisible()) await page.getByRole("button", { name: "更多聊天操作", exact: true }).click();
      await button.click();
    };
    await text(desktop).fill("先做调研"); await send(desktop);
    await expect(phone.getByText("正在调研", { exact: true })).toBeVisible();
    await expect(phone.getByRole("button", { name: "发送消息", exact: true })).toHaveCount(0);
    await expect(phone.getByRole("button", { name: "停止当前轮次", exact: true })).toBeVisible();
    await desktop.locator(".claude-send-choice [data-mode=next]").check();
    await text(desktop).fill("调研完再做另一项"); await send(desktop);
    await expect.poll(async () => (await hub.store.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE m.conversation_id=? AND d.status='pending' AND d.dispatched=0", [chat.id]))?.count).toBe(1);
    expect(steers).toEqual([]); expect(calls).toHaveLength(1);
    let controlBody = "", authorization = "";
    phone.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/steer")) { controlBody = request.postData()!; authorization = request.headers().authorization!; } });
    await phone.setViewportSize({width:320,height:400});
    await text(phone).fill("把范围缩小到移动端");
    await expect(phone.getByRole("button", { name: "发送消息", exact: true })).toHaveAttribute("title", "补充到当前任务，不改变待执行顺序");
    await expect(phone.getByRole("button",{name:"发送消息",exact:true})).toBeInViewport();
    await phone.getByRole("button", { name: "更多聊天操作", exact: true }).click();
    await expect(phone.getByRole("button",{name:"引导当前任务",exact:true})).toBeInViewport();
    await steer(phone);
    await phone.setViewportSize({width:390,height:844});
    for (const page of [desktop, phone]) await expect(page.getByText("CLI 已接收引导", { exact: true })).toBeVisible();
    expect(steers).toEqual(["把范围缩小到移动端"]); expect(calls).toHaveLength(1);
    await expect(text(phone)).toHaveValue("");
    const repeated = await fetch(`${hub.url}/api/conversations/${chat.id}/steer`, { method: "POST", headers: { authorization }, body: controlBody });
    expect(repeated.status).toBe(200); expect(steers).toHaveLength(1);
    const conflict = await fetch(`${hub.url}/api/conversations/${chat.id}/steer`, { method: "POST", headers: { authorization }, body: JSON.stringify({ ...JSON.parse(controlBody), text: "替换内容" }) });
    expect(conflict.status).toBe(409);
    rejectQueuedSteer = true;
    await text(phone).fill("排队中的补充不能送给别的任务"); await steer(phone);
    for (const page of [desktop, phone]) await expect(page.locator(".steering-receipt.rejected")).toContainText("这条消息仍在排队");
    await expect(text(phone)).toHaveValue("排队中的补充不能送给别的任务");
    expect(steers).toHaveLength(1); expect(calls).toHaveLength(1);
    rejectQueuedSteer = false; await text(phone).fill("");
    // Quotes/attachments must not be silently dropped by a text-only steer.
    await desktop.locator('input[type="file"][multiple]').setInputFiles({ name: "context.txt", mimeType: "text/plain", buffer: Buffer.from("context") });
    await text(desktop).fill("附上背景"); await steer(desktop);
    await expect(desktop.getByRole("alert")).toContainText("引导目前只接收纯文字");
    await expect(text(desktop)).toHaveValue("附上背景"); expect(steers).toHaveLength(1);
    for (const [page, device] of [[desktop, "desktop"], [phone, "phone"]] as const) await page.screenshot({ path: info.outputPath(`steering-${device}.png`), animations: "disabled" });
    release?.(); await expect.poll(() => calls.length).toBe(2);
    await expect(phone.locator("[data-message-id]").getByText("排队任务完成", { exact: true })).toBeVisible();
    await text(phone).fill("任务结束后的补充"); await phone.getByRole("button", { name: "更多聊天操作", exact: true }).click();
    // Status polls every 5s; allow the final host cleanup and network round trip
    // instead of racing a 5s assertion against that exact polling boundary.
    await expect.poll(() => runtime.activeRuns.size).toBe(0);
    await expect(phone.getByRole("button", { name: "引导当前任务", exact: true })).toHaveCount(0, { timeout: 8000 });
    await phone.getByRole("button", { name: "关闭聊天操作", exact: true }).click();
    await expect(text(phone)).toHaveValue("任务结束后的补充");
    for (const id of ["claude", "kimi", "agy"]) {
      await select(phone, `${id} 能力检查`); await text(phone).fill("保留这条草稿"); await phone.getByRole("button", { name: "更多聊天操作", exact: true }).click();
      await expect(phone.getByRole("button", { name: "引导当前任务", exact: true })).toHaveCount(0);
      await phone.getByRole("button", { name: "关闭聊天操作", exact: true }).click();
      await expect(text(phone)).toHaveValue("保留这条草稿");
    }
    for (const page of [desktop, phone]) {
      await page.reload(); await expect((page.viewportSize()?.width ?? 1360) <=760 ? mobileHome(page) : page.locator(".connection-pill.online")).toBeAttached(); await select(page, chat.title);
      await expect(page.getByText("CLI 已接收引导", { exact: true })).toBeVisible();
      await expect(page.locator(".steering-receipt.rejected")).toContainText("这条消息仍在排队");
    }
    expect(calls).toHaveLength(2); expect(steers).toHaveLength(1); expect(errors).toEqual([]);
  } finally {
    release?.(); await desktopContext.close().catch(() => {}); await phoneContext.close().catch(() => {});
    for (const gateway of gateways) await gateway.disconnect();
    await hub.close(); await rm(root, { recursive: true, force: true });
  }
});

test("OMP composer discovers a ready native steer within the initial polling window", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "omp-steering-readiness-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  let gateway: GatewayChannel | undefined;
  let release = () => {};
  try {
    const stateDir = path.join(root, "bot"), secret = randomBytes(32).toString("base64url");
    await mkdir(stateDir);
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "omp", locale: "zh" }));
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('test-omp','omp','omp',?)", [hashSecret(secret)]);
    const calls: string[] = [], steers: string[] = [];
    let nativeReady = false;
    gateway = await attachGateway({
      stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", secret, botId: "test-omp", engine: "omp",
      runtime: createCoreServiceRuntime(),
      bridge: {
        supportsSteering: () => true,
        inFlightSendBehavior: () => nativeReady ? "steer" : undefined,
        steerActiveTurn: async (input) => {
          expect(nativeReady && input.isCurrentTurn?.()).toBe(true);
          steers.push(input.text);
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          calls.push(input.text);
          if (input.text === "Queued once") return { text: "Queued reply" };
          nativeReady = false;
          await input.onEngineEvent?.({ type: "assistant_text", text: "Working: " + input.text, delta: true });
          await new Promise<void>((resolve) => {
            release = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          nativeReady = false;
          return { text: "Completed: " + input.text };
        },
      },
    });
    const chat = await hub.store.createConversation("owner", ["test-omp"], "omp readiness", "readiness");
    let notReadyReads = 0;
    page.on("response", (response) => {
      if (!response.url().includes(`/api/conversations/${chat.id}/steer?`)) return;
      void response.json().then((result) => {
        if (result.supported && result.targetId && !result.sendBehavior) notReadyReads++;
      }).catch(() => {});
    });
    await pair(page, hub);
    await select(page, chat.title);
    const input = page.getByRole("textbox", { name: "消息", exact: true });
    const send = async (text: string) => {
      await input.fill(text);
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
    };
    const picker = page.getByRole("radiogroup", { name: "发送方式" });
    const establishReadiness = async (text: string) => {
      const before = notReadyReads;
      await send(text);
      await expect(page.getByText("Working: " + text, { exact: true })).toBeVisible();
      await expect.poll(() => notReadyReads).toBeGreaterThan(before);
      await expect(picker).toHaveCount(0);
      const readyAt = Date.now();
      nativeReady = true;
      await expect(picker).toBeVisible({ timeout: 2600 });
      console.log(`OMP readiness ${text}: ${Date.now() - readyAt} ms`);
    };
    await establishReadiness("First turn");
    await picker.getByRole("radio", { name: /补充/ }).click();
    await send("Steered once");
    await expect.poll(() => steers).toEqual(["Steered once"]);
    expect(calls).toEqual(["First turn"]);
    release();
    await expect(page.locator("[data-message-id]").getByText("Completed: First turn", { exact: true })).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await establishReadiness("Second turn");
    await picker.getByRole("radio", { name: /排队|下一轮/ }).click();
    await send("Queued once");
    await expect.poll(async () => {
      const messages = (await hub.store.snapshot("owner", chat.id)).messages;
      return messages.filter(m => m.authorType === "user" && m.blocks.some(b => b.type === "text" && b.text === "Queued once")).length;
    }).toBe(1);
    expect(calls).toEqual(["First turn", "Second turn"]);
    expect(steers).toEqual(["Steered once"]);
    release();
    await expect(page.locator("[data-message-id]").getByText("Queued reply", { exact: true })).toBeVisible();
    expect(calls).toEqual(["First turn", "Second turn", "Queued once"]);
  } finally {
    release();
    await gateway?.disconnect();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an owner's steer is shown inside the one reply card of its turn, live, after reload and on a phone (#381)", async ({ browser }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "steering-order-381-"));
  const stateDir = path.join(root, "omp");
  await mkdir(stateDir);
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "omp", locale: "zh" }));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('alpha','omp','omp',?)", [hashSecret(secret)]);
  const desktopContext = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const desktop = await desktopContext.newPage(), phone = await phoneContext.newPage();
  let finishTurn = () => {};
  let emitPostSteer: (() => Promise<void>) | undefined;
  let confirmSteerApplied: (() => void) | undefined;
  let gateway: GatewayChannel | undefined;
  try {
    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      secret,
      botId: "alpha",
      engine: "omp",
      runtime: createCoreServiceRuntime(),
      bridge: {
        supportsSteering: () => true,
        supportsSteerOutcome: () => true,
        steerActiveTurn: async (steerInput) => {
          confirmSteerApplied = () => steerInput.onOutcome?.({ status: "applied", via: "fold" });
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          await input.onEngineEvent?.({ type: "assistant_text", text: "前期分析进行中", delta: true });
          emitPostSteer = async () => {
            // The engine may write more text immediately, without a tool or answer boundary.
            await input.onEngineEvent?.({ type: "assistant_text", text: "已切换到轻量方案继续执行", delta: true });
          };
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "前期分析进行中\n\n已切换到轻量方案继续执行" };
        },
      },
    });
    const chat = await hub.store.createConversation("owner", ["alpha"], "omp 排序验收", "order_381");
    for (const page of [desktop, phone]) {
      await pair(page, hub);
      await select(page, chat.title);
    }

    // One reply card for the turn, with the steer inside it and not as a
    // separate row after the reply. Live, it sits between the text streamed
    // before it was taken and the text after; finished, above the final answer.
    const assertInside = async (page: Page, receipt: string, live: boolean) => {
      await expect(page.locator("article[data-message-id]")).toHaveCount(2);
      const reply = page.locator("article.message.bot");
      await expect(reply).toHaveCount(1);
      const steer = reply.locator(".run-steer");
      await expect(steer).toHaveCount(1);
      const meta = steer.locator(".run-steer-meta");
      await expect(meta.locator("svg")).toHaveCount(0);
      await expect(meta.locator("time")).toBeVisible();
      const label = meta.getByText("补充", { exact: true });
      const body = steer.getByText("改用轻量方案", { exact: true });
      await expect(label).toBeVisible();
      await expect(body).toBeVisible();
      const quote = steer.locator(":scope > .message-blocks");
      const left = (await quote.boundingBox())!.x;
      expect(Math.abs((await label.boundingBox())!.x - left)).toBeLessThanOrEqual(1);
      expect((await body.boundingBox())!.x).toBeGreaterThan(left);
      await expect(steer.getByText(receipt, { exact: true })).toBeVisible();
      await expect(page.locator("article.message.user")).not.toContainText("改用轻量方案");
      const post = reply.locator(".native-run-prose .card-text").filter({ hasText: "已切换到轻量方案继续执行" });
      await expect(post).toHaveCount(1);
      const steerBox = (await steer.boundingBox())!, postBox = (await post.boundingBox())!;
      expect(steerBox.y + steerBox.height).toBeLessThanOrEqual(postBox.y + 1);
      if (live) {
        const pre = reply.locator(".native-run-prose .card-text").filter({ hasText: "前期分析进行中" });
        const preBox = (await pre.boundingBox())!;
        expect(preBox.y + preBox.height).toBeLessThanOrEqual(steerBox.y + 1);
      }
    };

    await desktop.getByRole("textbox", { name: "消息", exact: true }).fill("先做完整分析");
    await desktop.getByRole("button", { name: "发送消息", exact: true }).click();
    for (const page of [desktop, phone]) {
      await expect(page.getByText("前期分析进行中", { exact: true })).toBeVisible();
    }

    await desktop.getByRole("textbox", { name: "消息", exact: true }).fill("改用轻量方案");
    const steerBtn = desktop.getByRole("button", { name: "引导当前任务", exact: true });
    if (!await steerBtn.isVisible()) await desktop.getByRole("button", { name: "更多聊天操作", exact: true }).click();
    await steerBtn.click();
    for (const page of [desktop, phone]) {
      await expect(page.locator("article.message.bot .run-steer").getByText("CLI 已接收引导", { exact: true })).toBeVisible();
      // The reply keeps running in the same card: not sealed, no second card.
      await expect(page.locator("article.message.bot")).toHaveCount(1);
      await expect(page.getByRole("button", { name: "停止当前轮次", exact: true }).first()).toBeVisible();
    }
    confirmSteerApplied?.();
    await emitPostSteer?.();
    for (const page of [desktop, phone]) await assertInside(page, "补充已进入模型上下文", true);
    // The quote bar takes the black-and-white palette's accent (点缀色), not its black accent.
    const bar = phone.locator("article.message.bot .run-steer > .message-blocks");
    const look = (accent: string) => phone.evaluate(accent => { Object.assign(document.documentElement.dataset, { palette: "mono", monoAccent: accent }); }, accent);
    for (const [accent, rgb] of [["mist", "rgb(125, 142, 163)"], ["rose", "rgb(184, 149, 141)"]] as const) {
      await look(accent);
      await expect(bar).toHaveCSS("border-left-color", rgb);
    }
    await look("none");
    const accentColor = await phone.evaluate(() => { const probe = document.body.appendChild(document.createElement("i")); probe.style.color = "var(--accent)"; const color = getComputedStyle(probe).color; probe.remove(); return color; });
    await expect(bar).toHaveCSS("border-left-color", accentColor);

    finishTurn();
    for (const page of [desktop, phone]) {
      await expect(page.getByRole("button", { name: "停止当前轮次", exact: true })).toHaveCount(0, { timeout: 10_000 });
      await assertInside(page, "补充已进入模型上下文", false);
    }

    // The same view after a reload, from the stored records.
    for (const page of [desktop, phone]) {
      await page.reload();
      await expect((page.viewportSize()?.width ?? 1360) <= 760 ? mobileHome(page) : page.locator(".connection-pill.online")).toBeAttached();
      await select(page, chat.title);
      await assertInside(page, "补充已进入模型上下文", false);
    }

    // Actions on the folded input must still address the owner's record.
    const desktopInput = desktop.locator(".run-steer");
    await desktopInput.getByText("改用轻量方案", { exact: true }).click({ button: "right" });
    await desktop.getByRole("menuitem", { name: "回复", exact: true }).click();
    await expect(desktop.locator(".reply-preview")).toContainText("改用轻量方案");
    const phoneInput = phone.locator(".run-steer");
    await holdMessage(phone, phoneInput);
    const sheet = phone.getByRole("dialog", { name: "消息操作", exact: true });
    await expect(sheet.locator(".message-sheet-preview")).toContainText("改用轻量方案");
    await sheet.getByRole("button", { name: "多选消息", exact: true }).click();
    await expect(phone.getByRole("checkbox", { checked: true })).toContainText("改用轻量方案");
    await expect(phone.locator("article.message.bot")).toHaveAttribute("aria-checked", "false");
    await expect(phone.getByRole("checkbox", { checked: true })).toBeFocused();
    await expect(phone.getByRole("checkbox", { checked: true })).toBeInViewport();
    await phone.getByRole("region", { name: "多选消息" }).getByRole("button", { name: "取消" }).click();
    await expect(phoneInput).toBeFocused();
    // Accessibility services activate a focused item with a detail-zero click.
    await phoneInput.dispatchEvent("click", { detail: 0 });
    await expect(sheet.locator(".message-sheet-preview")).toContainText("改用轻量方案");
  } finally {
    finishTurn();
    await desktopContext.close().catch(() => {});
    await phoneContext.close().catch(() => {});
    await gateway?.disconnect();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
