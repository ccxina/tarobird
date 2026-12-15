import { preparePairing } from "./fixtures/pairing-invite.js";
import { singleHostCacheName } from "./fixtures/cache.js";
import { showDisconnectedBots, selectConversation } from "./fixtures/mobile.js";
import { waitForClientOnline } from "./fixtures/mobile.js";
import { test, expect, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { HubError } from "../../src/hub/store.js";
import { attachGateway } from "../../src/gateway/service.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { AntigravityAcpAdapter, type AgyAcpChildProcess, type SpawnAgyAcp } from "../../src/codex/antigravity-acp-adapter.js";
import { EventEmitter } from "node:events";
import { createServer } from "./fixtures/vite.js";
import type { Message } from "../../src/client-protocol/index.js";
import type { ClientCache } from "../src/storage.js";
import { questionDraftKey, type QuestionData } from "../src/question-draft.js";

async function measureContrast(page: Page, selector: string) {
  return page.evaluate((sel) => {
    const parse = (color: string): [number, number, number] => {
      const m = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) throw new Error(`unexpected color: ${color}`);
      return [Number(m[1]), Number(m[2]), Number(m[3])];
    };
    const lum = ([r, g, b]: [number, number, number]) => {
      const c = [r, g, b].map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); });
      return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
    };
    const ratio = (a: [number, number, number], b: [number, number, number]) => {
      const l1 = lum(a), l2 = lum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const el = document.querySelector(sel);
    if (!el) throw new Error(`missing ${sel}`);
    const card = el.closest(".rich-card") ?? document.body;
    const style = getComputedStyle(el);
    const cardStyle = getComputedStyle(card);
    const bg = parse(style.backgroundColor);
    const fg = parse(style.color);
    const surface = parse(cardStyle.backgroundColor);
    return { textContrast: ratio(fg, bg), surfaceContrast: ratio(bg, surface), bg: style.backgroundColor, fg: style.color };
  }, selector);
}

async function assertQuestionHeaderBodyAligned(page: Page) {
  const alignment = await page.evaluate(() => {
    const card = document.querySelector(".rich-card.is-question-card");
    const header = card?.querySelector<HTMLElement>(":scope > .card-header");
    const body = card?.querySelector<HTMLElement>(":scope > .card-body");
    const progress = card?.querySelector<HTMLElement>(".question-progress");
    if (!header || !body || !progress) throw new Error("missing question card header/body/progress");
    const headerStyle = getComputedStyle(header);
    const bodyStyle = getComputedStyle(body);
    return {
      inlineBodyPadding: body.style.padding,
      headerPaddingLeft: parseFloat(headerStyle.paddingLeft),
      bodyPaddingLeft: parseFloat(bodyStyle.paddingLeft),
      headerTextLeft: header.getBoundingClientRect().left + parseFloat(headerStyle.paddingLeft),
      progressLeft: progress.getBoundingClientRect().left,
    };
  });
  expect(alignment.inlineBodyPadding).toBe("");
  expect(alignment.bodyPaddingLeft).toBe(alignment.headerPaddingLeft);
  expect(Math.abs(alignment.headerTextLeft - alignment.progressLeft)).toBeLessThanOrEqual(1);
}

test("native questions preserve edits, custom answers and limits, and resolve across devices", async ({ browser }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "native-questions-")), stateDir = path.join(root, "instance");
  await mkdir(stateDir); await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "claude", locale: "zh" }));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  const secret = randomBytes(32).toString("base64url"), decisions: unknown[] = [];
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','产品助手',?)", [hashSecret(secret)]);
  const gateway = await attachGateway({ stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", botId: "alpha", secret, engine: "claude", runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: async (input) => {
    decisions.push(await input.onApprovalRequest?.({ engine: "claude", toolName: "AskUserQuestion", toolInput: { questions: [
      { header: "连接方式", question: "你希望手机怎样连接主电脑？", options: [{ label: "自动选择（推荐）", description: "在家使用局域网，外出时切换到已配置的远程线路。" }, { label: "只在局域网使用", description: "不需要额外服务器，离开家后暂时无法连接。" }] },
      { header: "同步内容", question: "请选择两项需要优先同步的内容。", multiSelect: true, minSelections: 2, maxSelections: 2, options: [{ label: "聊天记录", description: "在手机和电脑上继续同一段对话。" }, { label: "附件", description: "从不同设备查看图片和文件。" }, { label: "通知", description: "任务完成时提醒我。" }] },
    ] } }));
    return { text: "已按你的回答继续处理" };
  } } });
  await hub.store.createConversation("owner", ["alpha"], "客户端体验", "question-fixture");
  await hub.store.createConversation("owner", ["alpha"], "另一段对话", "other-fixture");
  const desktopContext = await browser.newContext({ viewport: { width: 1360, height: 900 } }), phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const desktop = await desktopContext.newPage(), phone = await phoneContext.newPage();
  async function pair(page: Page) {
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await waitForClientOnline(page);
  }
  async function select(page: Page, title: string, parentTitle?: string) { await selectConversation(page, title, parentTitle); }
  try {
    await pair(desktop); await pair(phone); await select(desktop, "客户端体验"); await select(phone, "客户端体验");
    await desktop.getByRole("textbox", { name: "消息", exact: true }).fill("请确认客户端设置"); await desktop.getByRole("button", { name: "发送消息", exact: true }).click();
    for (const page of [desktop, phone]) {
      await expect(page.getByRole("radio", { name: "自动选择（推荐）", exact: true })).not.toBeChecked();
      await expect(page.getByText("在家使用局域网，外出时切换到已配置的远程线路。", { exact: true })).toBeVisible();
      await assertQuestionHeaderBodyAligned(page);
    }
    // Verify brand-theme.css wins over lazy-loaded question-form.css in production builds:
    // unanswered current .question-step-index must stay legible in dark mode across palettes,
    // and theme tokens (--radius, --muted, --raised) must not be clobbered.
    for (const palette of ["mono", "white-violet", "cli"] as const) {
      await desktop.evaluate((p) => {
        document.documentElement.dataset.theme = "dark";
        document.documentElement.dataset.palette = p;
      }, palette);
      const stepIndexSelector = '.question-steps button.question-step[aria-current="step"] .question-step-index';
      await expect.poll(async () => (await measureContrast(desktop, stepIndexSelector)).textContrast).toBeGreaterThanOrEqual(4.5);
      const stepIndexContrast = await measureContrast(desktop, stepIndexSelector);
      expect(stepIndexContrast.textContrast).toBeGreaterThanOrEqual(4.5);
      if (palette === "mono") {
        await desktop.locator(".rich-card.is-question-card").screenshot({ path: info.outputPath("native-question-desktop-dark-unanswered.png"), animations: "disabled" });
        const tokens = await desktop.evaluate(() => {
          const probe = document.createElement("div");
          probe.style.display = "none";
          probe.style.color = "var(--muted)";
          probe.style.backgroundColor = "var(--raised)";
          document.body.appendChild(probe);
          const expectedMuted = getComputedStyle(probe).color;
          const expectedRaised = getComputedStyle(probe).backgroundColor;
          probe.remove();
          const option = document.querySelector<HTMLElement>(".question-option")!;
          const progress = document.querySelector<HTMLElement>(".question-progress")!;
          return {
            optionRadius: getComputedStyle(option).borderTopLeftRadius,
            optionBg: getComputedStyle(option).backgroundColor,
            progressColor: getComputedStyle(progress).color,
            expectedMuted,
            expectedRaised,
          };
        });
        expect(tokens.optionRadius).toBe("8px");
        expect(tokens.optionBg).toBe(tokens.expectedRaised);
        expect(tokens.progressColor).toBe(tokens.expectedMuted);
      }
    }
    await desktop.evaluate(() => {
      document.documentElement.dataset.theme = "light";
      document.documentElement.dataset.palette = "mono";
    });
    // Unsubmitted native answers must survive changing chats and a page reload,
    // including which question was being edited. They must not auto-submit.
    await desktop.locator('textarea[name="q0_other"]').fill("桌面尚未提交的草稿");
    await desktop.getByRole("button", { name: "下一题", exact: true }).click();
    await desktop.getByRole("checkbox", { name: "聊天记录", exact: true }).check();
    await select(desktop, "另一段对话"); await select(desktop, "客户端体验");
    await expect(desktop.getByRole("checkbox", { name: "聊天记录", exact: true })).toBeChecked();
    await desktop.reload(); await waitForClientOnline(desktop);
    await expect(desktop.getByRole("checkbox", { name: "聊天记录", exact: true })).toBeChecked();
    await desktop.getByRole("button", { name: "上一题", exact: true }).click();
    await expect(desktop.locator('textarea[name="q0_other"]')).toHaveValue("桌面尚未提交的草稿");
    await expect(phone.locator('textarea[name="q0_other"]')).toHaveValue("");
    expect(decisions).toHaveLength(0);
    await phone.getByRole("button", { name: "下一题", exact: true }).click();
    await expect(phone.getByText("请先回答这个问题", { exact: true })).toBeVisible(); expect(decisions).toHaveLength(0);
    await phone.getByRole("radio", { name: "自动选择（推荐）", exact: true }).check();
    await phone.locator('textarea[name="q0_other"]').fill("在家直连，出门由我手动选择线路");
    await expect(phone.getByRole("radio", { name: "自动选择（推荐）", exact: true })).not.toBeChecked();
    // A delayed rendering frame must not steal focus after the user has already
    // entered the next answer. Reproduces the real WebKit MCP form's lost input
    // without another paid model turn or relying on a timing-sensitive sleep.
    await phone.evaluate(() => {
      const target = window as typeof window & { releaseQuestionFrames?: () => void };
      const request = target.requestAnimationFrame, cancel = target.cancelAnimationFrame;
      const held = new Map<number, FrameRequestCallback>(); let id = 0;
      target.requestAnimationFrame = (callback) => { held.set(--id, callback); return id; };
      target.cancelAnimationFrame = (value) => { if (!held.delete(value)) cancel.call(target, value); };
      target.releaseQuestionFrames = () => {
        target.requestAnimationFrame = request; target.cancelAnimationFrame = cancel;
        delete target.releaseQuestionFrames;
        for (const callback of held.values()) callback(performance.now());
      };
    });
    await phone.getByRole("button", { name: "下一题", exact: true }).click();
    const nextAnswer = phone.locator('textarea[name="q1_other"]');
    const nextHeading = phone.getByRole("region", { name: "回答问题", exact: true }).getByRole("heading", { name: "同步内容", exact: true });
    await expect(nextHeading).toBeFocused();
    await nextAnswer.focus();
    await phone.evaluate(() => (window as typeof window & { releaseQuestionFrames: () => void }).releaseQuestionFrames());
    await expect(nextAnswer).toBeFocused();
    await phone.keyboard.insertText("手机确认"); await expect(nextAnswer).toHaveValue("手机确认");
    await nextAnswer.fill("");
    // Same-step actions must complete their focus work even when every other
    // state value is unchanged. A ref-only request can survive React's bailout
    // and steal focus on the first later keystroke instead.
    for (let attempt = 0; attempt < 2; attempt++) {
      await phone.getByRole("button", { name: "提交", exact: true }).click();
      await expect(phone.getByText("请先回答这个问题", { exact: true })).toBeVisible();
      await expect(nextHeading).toBeFocused();
    }
    await nextAnswer.click(); await phone.keyboard.insertText("补充");
    await expect(nextAnswer).toBeFocused(); await expect(nextAnswer).toHaveValue("补充");
    await nextAnswer.fill("");
    for (let attempt = 0; attempt < 2; attempt++) {
      await phone.getByRole("button", { name: "第 2 题：同步内容", exact: true }).click();
      await expect(nextHeading).toBeFocused();
    }
    await nextAnswer.click(); await phone.keyboard.insertText("继续填写");
    await expect(nextAnswer).toBeFocused(); await expect(nextAnswer).toHaveValue("继续填写");
    await nextAnswer.fill("");
    await phone.getByRole("checkbox", { name: "聊天记录", exact: true }).check();
    await phone.getByRole("button", { name: "提交", exact: true }).click();
    await expect(phone.getByText("所选数量不符合要求", { exact: true })).toBeVisible(); expect(decisions).toHaveLength(0);
    await phone.getByRole("checkbox", { name: "附件", exact: true }).check();
    await phone.getByRole("checkbox", { name: "通知", exact: true }).check();
    await phone.getByRole("button", { name: "提交", exact: true }).click();
    await expect(phone.getByText("所选数量不符合要求", { exact: true })).toBeVisible(); expect(decisions).toHaveLength(0);
    await phone.getByRole("checkbox", { name: "通知", exact: true }).uncheck();
    await phone.getByRole("button", { name: "上一题", exact: true }).click();
    await expect(phone.getByRole("region", { name: "回答问题", exact: true }).getByRole("heading", { name: "连接方式", exact: true })).toBeFocused();
    await expect(phone.getByRole("region", { name: "回答问题", exact: true })).toContainText("你希望手机怎样连接主电脑？");
    await expect(phone.locator('textarea[name="q0_other"]')).toHaveValue("在家直连，出门由我手动选择线路");
    await phone.screenshot({ path: info.outputPath("native-question-phone.png"), animations: "disabled" });
    await desktop.getByRole("radio", { name: "自动选择（推荐）", exact: true }).focus(); await desktop.keyboard.press("ArrowDown");
    await expect(desktop.getByRole("radio", { name: "只在局域网使用", exact: true })).toBeChecked();
    await desktop.screenshot({ path: info.outputPath("native-question-desktop.png"), animations: "disabled" });
    await phone.getByRole("button", { name: "下一题", exact: true }).click();
    await expect(phone.getByRole("checkbox", { name: "聊天记录", exact: true })).toBeChecked();
    await expect(phone.getByRole("checkbox", { name: "附件", exact: true })).toBeChecked();
    expect(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await phone.evaluate(() => document.documentElement.dataset.theme = "dark");
    await phone.screenshot({ path: info.outputPath("native-question-phone-dark.png"), animations: "disabled" });
    const enqueue = hub.store.enqueueAction.bind(hub.store);
    hub.store.enqueueAction = async () => { throw new HubError("fixture_storage_unavailable", 503); };
    await phone.getByRole("button", { name: "提交", exact: true }).click();
    await expect(phone.getByRole("button", { name: "提交", exact: true })).toBeDisabled();
    await expect(phone.getByText("答案发送失败，请在待发送项中重试或移除。", { exact: true })).toBeVisible({ timeout: 15000 });
    expect(decisions).toHaveLength(0);
    await phone.reload(); await waitForClientOnline(phone); await select(phone, "客户端体验");
    await expect(phone.getByRole("checkbox", { name: "聊天记录", exact: true })).toBeChecked();
    await expect(phone.getByRole("checkbox", { name: "附件", exact: true })).toBeChecked();
    await expect(phone.getByRole("button", { name: "提交", exact: true })).toBeDisabled();
    hub.store.enqueueAction = enqueue;
    await phone.getByRole("button", { name: "重试", exact: true }).click();
    for (const page of [desktop, phone]) {
      await expect(page.locator(".message-body").getByText("已按你的回答继续处理", { exact: true })).toBeVisible();
      await expect(page.getByRole("region", { name: "回答问题", exact: true })).toHaveCount(0);
    }
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ behavior: "allow", updatedInput: { answers: { "你希望手机怎样连接主电脑？": "在家直连，出门由我手动选择线路", "请选择两项需要优先同步的内容。": "聊天记录, 附件" } } });
  } finally { await desktopContext.close(); await phoneContext.close(); await gateway.disconnect(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test("same-step question focus completes before typing even while draft storage is delayed", async ({ page }) => {
  const server = await createServer({ server: { port: 0, strictPort: false, host: "127.0.0.1" } }); await server.listen();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/question-focus.html");
    const first = page.locator('textarea[name="q0_other"]');
    await expect(first).toBeEnabled(); await expect(first).not.toBeFocused();
    await first.fill("第一项");
    await page.getByRole("button", { name: "下一题", exact: true }).click();
    const heading = page.getByRole("heading", { name: "第二题", exact: true });
    const answer = page.locator('textarea[name="q1_other"]');
    await expect(heading).toBeFocused();
    // No value or error changes here, so a ref cannot force a React commit.
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.getByRole("button", { name: "第 2 题：第二题", exact: true }).click();
      await expect(heading).toBeFocused();
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.getByRole("button", { name: "提交", exact: true }).click();
      await expect(page.getByText("请先回答这个问题", { exact: true })).toBeVisible();
      await expect(heading).toBeFocused();
    }
    await answer.click(); await page.keyboard.insertText("第一字");
    await expect(answer).toBeFocused(); await page.keyboard.insertText("第二字");
    await expect(answer).toHaveValue("第一字第二字");
    await page.getByRole("button", { name: "上一题", exact: true }).click();
    await expect(page.getByRole("heading", { name: "第一题", exact: true })).toBeFocused();
    await expect(first).toHaveValue("第一项");
  } finally { await page.close(); await server.close(); }
});

test("question drafts follow form identity, survive snapshots and cannot return after resolution or identity reset", async ({ page }) => {
  const server = await createServer({ server: { port: 0, strictPort: false, host: "127.0.0.1" } }); await server.listen();
  const data: QuestionData = { version: 1, requestId: "question_a", questions: [{ question: "选择任务", header: "任务", multiSelect: false, required: true, allowFreeText: true, options: [{ label: "搜索" }, { label: "导出" }] }] };
  const message: Message = { id: "form_a", conversationId: "chat_a", authorId: "alpha", authorType: "bot", status: "complete", version: 1, createdAt: 1, blocks: [{ type: "card", elements: [{ type: "form", extra: { tarocub_questions: data }, children: [{ type: "button", name: "askq_submit", actionId: "answer", extra: { form_action_type: "submit" } }] }] }] };
  const changed = structuredClone(data); changed.questions[0]!.options.reverse();
  const changedMessage = structuredClone(message); changedMessage.version = 3;
  if (changedMessage.blocks[0]!.type === "card") changedMessage.blocks[0].elements[0]!.extra = { tarocub_questions: changed };
  const key = questionDraftKey(message.id, data), nextKey = questionDraftKey(message.id, changed), otherKey = questionDraftKey("form_b", data);
  try {
    await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/stream.html"); await page.waitForFunction(() => "streamCache" in window);
    const result = await page.evaluate(async ({ message, changedMessage, key, nextKey, otherKey }) => {
      const cache = (window as unknown as { streamCache: ClientCache }).streamCache;
      const identity = { deviceId: "draft_device", name: "fixture", publicKey: "fixture", hubPublicKey: "fixture_hub", routes: [] };
      await cache.saveIdentity(identity);
      const keys = async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = indexedDB.open("tarocub-v1"); r.onsuccess = () => resolve(r.result); r.onerror = reject; });
        try { return await new Promise<string[]>((resolve, reject) => { const r = db.transaction("settings").objectStore("settings").getAllKeys(); r.onsuccess = () => resolve(r.result.map(String).filter((k) => k.startsWith("question-draft:")).sort()); r.onerror = reject; }); } finally { db.close(); }
      };
      const apply = (m: Message, seq: number) => cache.apply({ v: 1, type: "event", conversationId: m.conversationId, seq, kind: "message.updated", payload: m, at: seq });
      await apply(message, 1);
      const firstWrite = cache.saveQuestionDraft(message.id, key, { values: { q0_other: "first" }, step: 0 }, identity);
      const secondWrite = cache.saveQuestionDraft(message.id, key, { values: { q0_other: "latest" }, step: 0 }, identity);
      const immediate = await cache.questionDraft(message.id, key, identity); await Promise.all([firstWrite, secondWrite]);
      const other: Message = { ...message, id: "form_b", conversationId: "chat_b" }; await apply(other, 1);
      await cache.saveQuestionDraft(other.id, otherKey, { values: { q0: "1" }, step: 0 }, identity);
      await apply({ ...message, version: 2 }, 2);
      const unchanged = await cache.questionDraft(message.id, key, identity);
      await apply(changedMessage, 3);
      await cache.saveQuestionDraft(message.id, key, { values: { q0_other: "stale render" }, step: 0 }, identity);
      const afterSchemaChange = await keys();
      await cache.saveQuestionDraft(message.id, nextKey, { values: { q0_other: "new options" }, step: 0 }, identity);
      const conversation = { id: "chat_a", type: "direct" as const, title: "Draft", ownerId: "owner", botIds: ["alpha"], archived: false, createdAt: 1 };
      await cache.acceptSnapshot({ v: 1, type: "snapshot.begin", id: "keep", conversation, seq: 100, after: 3, readSeq: 0 });
      await cache.acceptSnapshot({ v: 1, type: "snapshot.message", id: "keep", index: 0, message: changedMessage, contentSeq: 100, unreadSeq: 0 });
      await cache.acceptSnapshot({ v: 1, type: "snapshot.end", id: "keep", count: 1 });
      const snapshotPreserved = await cache.questionDraft(message.id, nextKey, identity);
      await cache.acceptSnapshot({ v: 1, type: "snapshot.begin", id: "remove", conversation, seq: 200, after: 100, readSeq: 0 });
      await cache.acceptSnapshot({ v: 1, type: "snapshot.end", id: "remove", count: 0 });
      const afterSnapshotRemoval = await keys();
      await apply({ ...other, version: 2, blocks: [{ type: "text", text: "已提交" }] }, 2);
      await cache.saveQuestionDraft(other.id, otherKey, { values: { q0_other: "late after resolve" }, step: 0 }, identity);
      const afterResolution = await keys();
      await apply({ ...other, version: 3 }, 3);
      await cache.saveQuestionDraft(other.id, otherKey, { values: { q0_other: "private old identity" }, step: 0 }, identity);
      await cache.saveIdentity({ ...identity, deviceId: "replacement", hubPublicKey: "replacement_hub" });
      await cache.saveQuestionDraft(other.id, otherKey, { values: { q0_other: "late old identity" }, step: 0 }, identity);
      return { immediate, unchanged, afterSchemaChange, snapshotPreserved, afterSnapshotRemoval, afterResolution, afterIdentityChange: await keys() };
    }, { message, changedMessage, key, nextKey, otherKey });
    expect(result.immediate).toEqual({ values: { q0_other: "latest" }, step: 0 }); expect(result.unchanged).toEqual(result.immediate);
    expect(result.afterSchemaChange).toEqual([otherKey]);
    expect(result.snapshotPreserved).toEqual({ values: { q0_other: "new options" }, step: 0 });
    expect(result.afterSnapshotRemoval).toEqual([otherKey]); expect(result.afterResolution).toEqual([]); expect(result.afterIdentityChange).toEqual([]);
  } finally { await page.close(); await server.close(); }
});

test("async free-text questions show every prompt, retain offline answers and settle on both devices", async ({ browser }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "async-questions-")), stateDir = path.join(root, "instance");
  await mkdir(stateDir); await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "zh" }));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  const secret = randomBytes(32).toString("base64url"), replies: string[] = [];
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','整理助手',?)", [hashSecret(secret)]);
  const runtime = createCoreServiceRuntime();
  const gateway = await attachGateway({ stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", botId: "alpha", secret, engine: "codex", runtime, bridge: { handleAuthorizedMessage: async input => {
    if (replies.length === 0) {
      replies.push(input.text);
      await input.onEngineEvent?.({ type: "user_input_request", toolName: "request_user_input_async", requestId: "async_fixture", toolInput: { questions: [
        { title: "有几项内容还不确定，你希望怎样整理？" }, { title: "整理完成后用什么格式展示？", options: ["表格", "清单"] },
      ] } });
      return { text: "我先继续处理其他内容，等你补充。" };
    }
    replies.push(input.text); return { text: "已收到两项回答，按你的要求继续整理。" };
  } } });
  const conversation = await hub.store.createConversation("owner", ["alpha"], "整理资料", "async-browser");
  const desktopContext = await browser.newContext(), phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const desktop = await desktopContext.newPage(), phone = await phoneContext.newPage();
  async function pair(page: Page) {
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await waitForClientOnline(page); await selectConversation(page, conversation.title);
  }
  try {
    await pair(desktop); await pair(phone);
    await desktop.getByRole("textbox", { name: "消息", exact: true }).fill("帮我整理资料"); await desktop.getByRole("button", { name: "发送消息", exact: true }).click();
    for (const page of [desktop, phone]) {
      await expect(page.getByRole("region", { name: "回答问题", exact: true })).toBeVisible();
      await expect(page.getByText("有几项内容还不确定，你希望怎样整理？", { exact: true })).toHaveCount(1);
      await expect(page.locator('textarea[name="q0_other"]')).toBeEnabled();
    }
    await expect.poll(() => runtime.chatQueue.isBusy(`lark:${conversation.id}`)).toBe(false);
    await phone.locator('textarea[name="q0_other"]').fill("不确定的单独列出，其他照常整理");
    await phone.screenshot({ path: info.outputPath("async-question-phone.png"), animations: "disabled" });
    await phone.getByRole("button", { name: "下一题", exact: true }).click();
    await phone.getByRole("radio", { name: "表格", exact: true }).check();
    // Reload only after the queued IndexedDB save has committed.
    await phone.waitForFunction(async databaseName => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open(databaseName); request.onsuccess = () => resolve(request.result); request.onerror = reject; });
      try { return await new Promise<boolean>((resolve, reject) => {
        const request = db.transaction("settings").objectStore("settings").getAll();
        request.onsuccess = () => resolve(request.result.some(value => typeof value === "string" && value.includes('"q1":"0"'))); request.onerror = reject;
      }); } finally { db.close(); }
    }, await singleHostCacheName(phone));
    // WebKit's offline flag leaves established WebSockets connected. Reload
    // from the saved draft while explicitly withholding socket handshakes.
    await showDisconnectedBots(phone);
    let offline = true;
    await phone.routeWebSocket("**/ws", socket => { if (!offline) socket.connectToServer(); });
    await phone.reload(); await selectConversation(phone, conversation.title);
    await expect(phone.getByRole("radio", { name: "表格", exact: true })).toBeChecked();
    await phone.getByRole("button", { name: "提交", exact: true }).click();
    await expect(phone.getByText("答案已保存，联网后自动提交。", { exact: true })).toBeVisible();
    expect(replies).toHaveLength(1);
    offline = false; await phone.reload(); await waitForClientOnline(phone); await selectConversation(phone, conversation.title);
    for (const page of [desktop, phone]) {
      await expect(page.getByRole("region", { name: "回答问题", exact: true })).toHaveCount(0);
      await expect(page.locator(".message-body").getByText("已收到两项回答，按你的要求继续整理。", { exact: true })).toBeVisible();
    }
    expect(replies).toHaveLength(2); expect(replies[1]).toContain("不确定的单独列出，其他照常整理"); expect(replies[1]).toContain("表格");
    expect(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await phone.screenshot({ path: info.outputPath("async-question-submitted-phone.png"), animations: "disabled" });
  } finally { await desktopContext.close(); await phoneContext.close(); await gateway.disconnect(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test("single native question has one heading, no redundant progress, and still submits a custom answer", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const root = await mkdtemp(path.join(os.tmpdir(), "one-question-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','产品助手','fixture')");
    const chat = await hub.store.createConversation("owner", ["alpha"], "确认事项", "one-question");
    const data: QuestionData = { version: 1, requestId: "one", questions: [{ header: "问题 1", question: "是否已经允许磁盘访问？", multiSelect: false, required: true, allowFreeText: true, options: [{ label: "已允许访问" }, { label: "现在不在电脑旁" }] }] };
    await hub.store.publishBotMessage("alpha", { conversationId: chat.id, blocks: [{ type: "card", title: "问题 1", elements: [{ type: "form", extra: { tarocub_questions: data }, children: [{ type: "button", name: "askq_submit", actionId: "one-answer", extra: { form_action_type: "submit" } }] }] }] });
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await waitForClientOnline(page); await showDisconnectedBots(page); await selectConversation(page, chat.title);
    const form = page.getByRole("region", { name: "回答问题", exact: true });
    await expect(form.getByRole("heading")).toHaveText("请确认");
    await expect(page.locator(".question-progress")).toHaveCount(0); await expect(page.locator(".card-header")).toHaveCount(0);
    await expect(form.getByRole("button", { name: "上一题", exact: true })).toHaveCount(0);
    await form.locator('textarea[name="q0_other"]').fill("没看到提示，现在不在电脑旁");
    await page.screenshot({ path: info.outputPath("single-question-phone.png"), animations: "disabled" });
    expect(await hub.store.pendingActions("alpha")).toEqual([]);
    await form.getByRole("button", { name: "提交", exact: true }).click();
    await expect.poll(async () => (await hub.store.pendingActions("alpha")).length).toBe(1);
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test("Antigravity 4-question elicitation pairs companion Other inline, avoids duplicate prompt/heading, supports back-navigation edits on desktop and mobile, and delivers exact keys to AGY (#353)", async ({ browser }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agy-353-e2e-")), stateDir = path.join(root, "instance"), workspace = path.join(root, "workspace");
  await mkdir(stateDir); await mkdir(workspace);
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "antigravity", antigravityRuntime: "acp", approvalMode: "normal", locale: "zh" }));

  let elicitationResult: Record<string, unknown> | undefined;
  let pendingPromptId: number | string | undefined;
  let childStdout: EventEmitter | undefined;
  const emit = (msg: Record<string, unknown>) => childStdout?.emit("data", `${JSON.stringify(msg)}\n`);
  const spawnFn: SpawnAgyAcp = (() => {
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    childStdout = stdout;
    let buf = "";
    const stdin = {
      write(chunk: string | Buffer, cb?: (err?: Error | null) => void) {
        buf += chunk.toString();
        const lines = buf.split("\n"); buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };
          if (!msg.method && msg.id === "elicit-353") {
            elicitationResult = msg.result;
            emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-e2e-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已收到全部回答并继续完成。" } } } });
            if (pendingPromptId !== undefined) emit({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
            continue;
          }
          if (msg.method === "initialize") {
            emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.21" }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } }, authMethods: [] } });
          } else if (msg.method === "session/new") {
            emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-e2e-1", modes: { currentModeId: "default", availableModes: [] }, configOptions: [] } });
          } else if (msg.method === "session/resume") {
            emit({ jsonrpc: "2.0", id: msg.id, result: { modes: { currentModeId: "default", availableModes: [] }, configOptions: [] } });
          } else if (msg.method === "session/prompt") {
            pendingPromptId = msg.id;
            const toolCallId = "call_e2e_353";
            emit({
              jsonrpc: "2.0", method: "session/update",
              params: {
                sessionId: "agy-e2e-1",
                update: {
                  sessionUpdate: "tool_call", toolCallId, name: "ask_question", status: "pending", kind: "other", title: "Run ask_question",
                  rawInput: {
                    questions: [
                      { question: "Favorite color?", options: ["Red", "Blue", "Green"], is_multi_select: false },
                      { question: "Favorite fruit?", options: ["Apple", "Banana", "Pear"], is_multi_select: false },
                      { question: "Which drinks should we prepare for the fictional test meetup?", options: ["Tea", "Coffee", "Water"], is_multi_select: true },
                      { question: "Favorite season?", options: ["Spring", "Summer", "Autumn"], is_multi_select: false },
                    ],
                  },
                },
              },
            });
            emit({
              jsonrpc: "2.0", id: "elicit-353", method: "elicitation/create",
              params: {
                sessionId: "agy-e2e-1", toolCallId, mode: "form", message: "The agent has 4 questions.",
                requestedSchema: {
                  type: "object",
                  properties: {
                    q1: { type: "string", title: "Favorite color?", oneOf: [{ const: "1", title: "Red" }, { const: "2", title: "Blue" }, { const: "3", title: "Green" }] },
                    q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: Favorite color?" },
                    q2: { type: "string", title: "Favorite fruit?", oneOf: [{ const: "1", title: "Apple" }, { const: "2", title: "Banana" }, { const: "3", title: "Pear" }] },
                    q2_other: { type: "string", title: "Other", description: "Optional free-form answer to: Favorite fruit?" },
                    q3: { type: "array", title: "Which drinks should we prepare for the fictional test meetup?", items: { anyOf: [{ const: "1", title: "Tea" }, { const: "2", title: "Coffee" }, { const: "3", title: "Water" }] } },
                    q3_other: { type: "string", title: "Other", description: "Optional free-form answer to: Which drinks should we prepare for the fictional test meetup?" },
                    q4: { type: "string", title: "Favorite season?", oneOf: [{ const: "1", title: "Spring" }, { const: "2", title: "Summer" }, { const: "3", title: "Autumn" }] },
                    q4_other: { type: "string", title: "Other", description: "Optional free-form answer to: Favorite season?" },
                  },
                },
              },
            });
          } else if (msg.method === "session/close") {
            emit({ jsonrpc: "2.0", id: msg.id, result: {} });
          }
        }
        cb?.(null); return true;
      },
      end(cb?: () => void) { cb?.(); },
      destroy() {},
    };
    const child = new EventEmitter() as EventEmitter & AgyAcpChildProcess & { pid: number; killed: boolean; kill: () => boolean };
    child.pid = 99353; child.stdout = stdout as unknown as AgyAcpChildProcess["stdout"]; child.stderr = stderr as unknown as AgyAcpChildProcess["stderr"];
    child.stdin = stdin as unknown as AgyAcpChildProcess["stdin"]; child.killed = false;
    child.kill = () => { child.killed = true; queueMicrotask(() => child.emit("close", null, "SIGTERM")); return true; };
    return child;
  }) as SpawnAgyAcp;

  const adapter = new AntigravityAcpAdapter("agy", { configPath: path.join(stateDir, "config.json"), workspacePath: workspace, spawnFn, killProcessTreeFn: () => {}, supportsSwarmFn: async () => true });
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('agy-bot','AGY 助手',?)", [hashSecret(secret)]);
  const gateway = await attachGateway({
    stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", botId: "agy-bot", secret, engine: "antigravity", runtime: createCoreServiceRuntime(),
    bridge: { handleAuthorizedMessage: async (input) => {
      const { sessionId } = await adapter.createSession(1);
      return adapter.sendUserMessage(sessionId, { text: input.text, files: [], locale: "zh", onApprovalRequest: input.onApprovalRequest });
    } },
  });
  await hub.store.createConversation("owner", ["agy-bot"], "AGY 提问卡", "agy-353");
  const desktopContext = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const desktop = await desktopContext.newPage(), phone = await phoneContext.newPage();
  async function pair(page: Page) {
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await waitForClientOnline(page);
    await selectConversation(page, "AGY 提问卡");
  }
  try {
    await pair(desktop); await pair(phone);
    await desktop.getByRole("textbox", { name: "消息", exact: true }).fill("请发起四个偏好问题");
    await desktop.getByRole("button", { name: "发送消息", exact: true }).click();

    for (const page of [desktop, phone]) {
      const form = page.getByRole("region", { name: "回答问题", exact: true });
      await expect(form).toBeVisible();
      // Exactly 4 logical steps (NOT 8 alternating steps with standalone "Other").
      await expect(form.locator(".question-progress")).toContainText("问题 1 / 4");
      await expect(form.locator(".question-steps button")).toHaveCount(4);
      await expect(form.locator(".question-steps")).not.toContainText("Other");
      // Identical heading and prompt must appear ONCE (not duplicated as h3 + body).
      await expect(form.locator("h3")).toHaveCount(0);
      await expect(form.getByRole("heading", { name: "Favorite color?", exact: true })).toHaveCount(1);
    }

    // Step 1: pick Blue initially.
    const dForm = desktop.getByRole("region", { name: "回答问题", exact: true });
    await dForm.getByRole("radio", { name: "Blue", exact: true }).check();
    await dForm.getByRole("button", { name: "下一题", exact: true }).click();

    // Step 2: pick Apple, then replace with custom Other text.
    await expect(dForm.locator(".question-progress")).toContainText("问题 2 / 4");
    await dForm.getByRole("radio", { name: "Apple", exact: true }).check();
    await dForm.locator('textarea[name="q1_other"]').fill("Mango");
    await expect(dForm.getByRole("radio", { name: "Apple", exact: true })).not.toBeChecked();
    await dForm.getByRole("button", { name: "下一题", exact: true }).click();

    // Step 3 (multi-select with long question): check prompt appears once, pick Tea + Water + Oolong.
    const longPrompt = "Which drinks should we prepare for the fictional test meetup?";
    await expect(dForm.locator(".question-progress")).toContainText("问题 3 / 4");
    await expect(dForm.locator("h3")).toHaveCount(0);
    await expect(dForm.getByRole("heading", { name: longPrompt, exact: true })).toHaveCount(1);
    await expect(dForm.locator(".question-prompt-heading")).toHaveCount(1);
    await dForm.getByRole("checkbox", { name: "Tea", exact: true }).check();
    await dForm.getByRole("checkbox", { name: "Water", exact: true }).check();
    await dForm.locator('textarea[name="q2_other"]').fill("Oolong");

    // Check mobile width on Step 3 too (no horizontal overflow with long header/prompt).
    const pForm = phone.getByRole("region", { name: "回答问题", exact: true });
    await pForm.getByRole("button", { name: `第 3 题：${longPrompt}`, exact: true }).click();
    await expect(pForm.getByRole("heading", { name: longPrompt, exact: true })).toBeVisible();
    await expect(pForm.locator("h3")).toHaveCount(0);
    expect(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await phone.screenshot({ path: info.outputPath("agy-353-mobile-step3.png"), animations: "disabled" });
    await desktop.screenshot({ path: info.outputPath("agy-353-desktop-step3.png"), animations: "disabled" });

    // Navigate back and edit Step 1 (Blue -> Red), Step 2 (Mango -> Custom dragonfruit), Step 3 (Water -> Coffee).
    await dForm.getByRole("button", { name: "第 1 题：Favorite color?", exact: true }).click();
    await dForm.getByRole("radio", { name: "Red", exact: true }).check();
    await dForm.getByRole("button", { name: "下一题", exact: true }).click();
    await dForm.locator('textarea[name="q1_other"]').fill("Custom dragonfruit");
    await dForm.getByRole("button", { name: "下一题", exact: true }).click();
    await dForm.getByRole("checkbox", { name: "Water", exact: true }).uncheck();
    await dForm.getByRole("checkbox", { name: "Coffee", exact: true }).check();

    // Step 4: leave optional question completely unanswered and submit!
    await dForm.getByRole("button", { name: "下一题", exact: true }).click();
    await expect(dForm.locator(".question-progress")).toContainText("问题 4 / 4");
    await expect(dForm.locator(".question-progress")).toContainText("已回答 3 项");
    await dForm.getByRole("button", { name: "提交", exact: true }).click();

    for (const page of [desktop, phone]) {
      await expect(page.locator(".message-body").getByText("已收到全部回答并继续完成。", { exact: true })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole("region", { name: "回答问题", exact: true })).toHaveCount(0);
    }
    expect(elicitationResult).toEqual({
      action: "accept",
      content: {
        q1: "1",
        q2_other: "Custom dragonfruit",
        q3: ["1", "2"],
        q3_other: "Oolong",
      },
    });
  } finally {
    await desktopContext.close(); await phoneContext.close(); await gateway.disconnect(); await adapter.destroy(); await hub.close(); await rm(root, { recursive: true, force: true });
  }
});

test("answering an AskUserQuestion card places follow-up output below the card live, after reload, and on mobile (#381)", async ({ browser }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ask-card-order-381-"));
  const stateDir = path.join(root, "instance");
  await mkdir(stateDir);
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "omp", locale: "zh" }));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('alpha','策略助手','omp',?)", [hashSecret(secret)]);
  const gateway = await attachGateway({
    stateDir,
    url: hub.instanceUrl.replace("http", "ws") + "/instance",
    botId: "alpha",
    secret,
    engine: "omp",
    runtime: createCoreServiceRuntime(),
    bridge: {
      handleAuthorizedMessage: async (input) => {
        await input.onEngineEvent?.({ type: "assistant_text", text: "先向你确认部署策略：", delta: true });
        await input.onApprovalRequest?.({
          engine: "omp",
          toolName: "AskUserQuestion",
          toolInput: {
            questions: [{
              header: "部署策略",
              question: "选择本次部署策略？",
              options: [{ label: "稳妥灰度" }, { label: "直接全量" }],
            }],
          },
        });
        await input.onEngineEvent?.({ type: "assistant_text", text: "已按稳妥灰度策略完成部署。", delta: true });
        return { text: "先向你确认部署策略：\n\n已按稳妥灰度策略完成部署。" };
      },
    },
  });
  const chat = await hub.store.createConversation("owner", ["alpha"], "提问排序验收", "ask_order_381");
  const desktopContext = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const desktop = await desktopContext.newPage(), phone = await phoneContext.newPage();
  async function pairPage(page: Page) {
    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page);
  }
  const assertOrder = async (page: Page) => {
    const texts = await page.locator("[data-message-id]").allInnerTexts();
    const idxPrompt = texts.findIndex((t) => t.includes("请帮我配置部署策略"));
    const idxPre = texts.findIndex((t) => t.includes("先向你确认部署策略："));
    const idxCard = texts.findIndex((t) => t.includes("选择本次部署策略？") || t.includes("稳妥灰度") && !t.includes("已完成") && !t.includes("完成部署"));
    const idxPost = texts.findIndex((t) => t.includes("已按稳妥灰度策略完成部署。"));
    expect(idxPrompt).toBeGreaterThanOrEqual(0);
    expect(idxPre).toBeGreaterThan(idxPrompt);
    expect(idxCard).toBeGreaterThan(idxPre);
    expect(idxPost).toBeGreaterThan(idxCard);
    expect(texts[idxPre]).not.toContain("已按稳妥灰度策略完成部署");
    expect(texts[idxPost]).not.toContain("先向你确认部署策略");
  };
  try {
    await pairPage(desktop);
    await pairPage(phone);
    await selectConversation(desktop, chat.title);
    await selectConversation(phone, chat.title);

    await desktop.getByRole("textbox", { name: "消息", exact: true }).fill("请帮我配置部署策略");
    await desktop.getByRole("button", { name: "发送消息", exact: true }).click();
    for (const page of [desktop, phone]) {
      await expect(page.getByText("先向你确认部署策略：", { exact: true })).toBeVisible();
      await expect(page.getByRole("radio", { name: "稳妥灰度", exact: true })).toBeVisible();
    }

    await phone.getByRole("radio", { name: "稳妥灰度", exact: true }).check();
    await phone.getByRole("button", { name: "提交", exact: true }).click();

    for (const page of [desktop, phone]) {
      await expect(page.locator(".message-body").getByText("已按稳妥灰度策略完成部署。", { exact: true })).toBeVisible();
      await expect(page.getByRole("region", { name: "回答问题", exact: true })).toHaveCount(0);
      await assertOrder(page);
    }

    for (const page of [desktop, phone]) {
      await page.reload();
      await waitForClientOnline(page);
      await selectConversation(page, chat.title);
      await expect(page.locator(".message-body").getByText("已按稳妥灰度策略完成部署。", { exact: true })).toBeVisible();
      await assertOrder(page);
    }
  } finally {
    await desktopContext.close().catch(() => {});
    await phoneContext.close().catch(() => {});
    await gateway.disconnect();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Antigravity 4-question Chinese card uses compact steps, parsed options, expandable Other, and high-contrast CTA across light/dark and desktop/mobile (#803)", async ({ browser }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agy-803-e2e-")), stateDir = path.join(root, "instance"), workspace = path.join(root, "workspace");
  await mkdir(stateDir); await mkdir(workspace);
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "antigravity", antigravityRuntime: "acp", approvalMode: "normal", locale: "zh" }));

  const q1Prompt = "这份示例报告你希望写多长?";
  const q2Prompt = "封面配色选哪一种？（上一份刚用过浅蓝方案）";
  const q3Prompt = "附录图示想怎么搭配?";
  const q4Prompt = "结论部分的表述风格怎么定?";
  const q1Opt1 = "(Recommended) 中等篇幅（约 1200 字，要点完整、便于快速阅读）";
  const q1Opt2 = "较长篇幅（约 1600 字，把 5 个模块和细节全部讲透）";
  const q1Opt3 = "简短篇幅（约 800 字，只列结论和下一步）";
  const q2Opt1 = "(Recommended) 浅灰极简方案（干净利落、突出数据图表）";
  const q2Opt2 = "深色高对比方案（层次分明、适合投屏演示）";
  const q3Opt1 = "数据汇总表格（集中对比各项指标）";
  const q3Opt2 = "流程示意图（直观展示处理步骤）";
  const q3Opt3 = "简笔示意图（轻松易懂、适合过渡）";
  const q4Opt1 = "(Recommended) 客观陈述为主（列出依据、语气平实）";
  const q4Opt2 = "直接给出建议（观点更鲜明）";

  let elicitationResult: Record<string, unknown> | undefined;
  let pendingPromptId: number | string | undefined;
  let childStdout: EventEmitter | undefined;
  const emit = (msg: Record<string, unknown>) => childStdout?.emit("data", `${JSON.stringify(msg)}\n`);
  const spawnFn: SpawnAgyAcp = (() => {
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    childStdout = stdout;
    let buf = "";
    const stdin = {
      write(chunk: string | Buffer, cb?: (err?: Error | null) => void) {
        buf += chunk.toString();
        const lines = buf.split("\n"); buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };
          if (!msg.method && msg.id === "elicit-803") {
            elicitationResult = msg.result;
            emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-803-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "好的，已按你的 4 项选择开始构思示例报告。" } } } });
            if (pendingPromptId !== undefined) emit({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
            continue;
          }
          if (msg.method === "initialize") {
            emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.21" }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } }, authMethods: [] } });
          } else if (msg.method === "session/new") {
            emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-803-1", modes: { currentModeId: "default", availableModes: [] }, configOptions: [] } });
          } else if (msg.method === "session/resume") {
            emit({ jsonrpc: "2.0", id: msg.id, result: { modes: { currentModeId: "default", availableModes: [] }, configOptions: [] } });
          } else if (msg.method === "session/prompt") {
            pendingPromptId = msg.id;
            const toolCallId = "call_e2e_803";
            emit({
              jsonrpc: "2.0", method: "session/update",
              params: {
                sessionId: "agy-803-1",
                update: {
                  sessionUpdate: "tool_call", toolCallId, name: "ask_question", status: "pending", kind: "other", title: "Run ask_question",
                  rawInput: {
                    questions: [
                      { question: q1Prompt, options: [q1Opt1, q1Opt2, q1Opt3], is_multi_select: false },
                      { question: q2Prompt, options: [q2Opt1, q2Opt2], is_multi_select: false },
                      { question: q3Prompt, options: [q3Opt1, q3Opt2, q3Opt3], is_multi_select: true },
                      { question: q4Prompt, options: [q4Opt1, q4Opt2], is_multi_select: false },
                    ],
                  },
                },
              },
            });
            emit({
              jsonrpc: "2.0", id: "elicit-803", method: "elicitation/create",
              params: {
                sessionId: "agy-803-1", toolCallId, mode: "form", message: "The agent has 4 questions.",
                requestedSchema: {
                  type: "object",
                  properties: {
                    q1: { type: "string", title: q1Prompt, oneOf: [{ const: "1", title: q1Opt1 }, { const: "2", title: q1Opt2 }, { const: "3", title: q1Opt3 }] },
                    q1_other: { type: "string", title: "Other", description: `Optional free-form answer to: ${q1Prompt}` },
                    q2: { type: "string", title: q2Prompt, oneOf: [{ const: "1", title: q2Opt1 }, { const: "2", title: q2Opt2 }] },
                    q2_other: { type: "string", title: "Other", description: `Optional free-form answer to: ${q2Prompt}` },
                    q3: { type: "array", title: q3Prompt, items: { anyOf: [{ const: "1", title: q3Opt1 }, { const: "2", title: q3Opt2 }, { const: "3", title: q3Opt3 }] } },
                    q3_other: { type: "string", title: "Other", description: `Optional free-form answer to: ${q3Prompt}` },
                    q4: { type: "string", title: q4Prompt, oneOf: [{ const: "1", title: q4Opt1 }, { const: "2", title: q4Opt2 }] },
                    q4_other: { type: "string", title: "Other", description: `Optional free-form answer to: ${q4Prompt}` },
                  },
                },
              },
            });
          } else if (msg.method === "session/close") {
            emit({ jsonrpc: "2.0", id: msg.id, result: {} });
          }
        }
        cb?.(null); return true;
      },
      end(cb?: () => void) { cb?.(); },
      destroy() {},
    };
    const child = new EventEmitter() as EventEmitter & AgyAcpChildProcess & { pid: number; killed: boolean; kill: () => boolean };
    child.pid = 99803; child.stdout = stdout as unknown as AgyAcpChildProcess["stdout"]; child.stderr = stderr as unknown as AgyAcpChildProcess["stderr"];
    child.stdin = stdin as unknown as AgyAcpChildProcess["stdin"]; child.killed = false;
    child.kill = () => { child.killed = true; queueMicrotask(() => child.emit("close", null, "SIGTERM")); return true; };
    return child;
  }) as SpawnAgyAcp;

  const adapter = new AntigravityAcpAdapter("agy", { configPath: path.join(stateDir, "config.json"), workspacePath: workspace, spawnFn, killProcessTreeFn: () => {}, supportsSwarmFn: async () => true });
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('agy-sample','示例 AGY 助手',?)", [hashSecret(secret)]);
  const gateway = await attachGateway({
    stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", botId: "agy-sample", secret, engine: "antigravity", runtime: createCoreServiceRuntime(),
    bridge: { handleAuthorizedMessage: async (input) => {
      const { sessionId } = await adapter.createSession(1);
      return adapter.sendUserMessage(sessionId, { text: input.text, files: [], locale: "zh", onApprovalRequest: input.onApprovalRequest });
    } },
  });
  await hub.store.createConversation("owner", ["agy-sample"], "示例报告构思", "agy-803");
  const desktopContext = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const desktop = await desktopContext.newPage(), phone = await phoneContext.newPage();

  async function pair(page: Page) {
    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await waitForClientOnline(page);
    await selectConversation(page, "示例报告构思");
  }

  async function assertSingleRowSteps(page: Page) {
    const rows = await page.locator(".native-question .question-steps button").evaluateAll((buttons) =>
      buttons.map((b) => {
        const r = b.getBoundingClientRect();
        return { top: Math.round(r.top), height: Math.round(r.height) };
      }),
    );
    expect(rows).toHaveLength(4);
    const minTop = Math.min(...rows.map((r) => r.top));
    const maxTop = Math.max(...rows.map((r) => r.top));
    expect(maxTop - minTop).toBeLessThanOrEqual(2);
    const navHeight = (await page.locator(".native-question .question-steps").boundingBox())!.height;
    expect(navHeight).toBeLessThanOrEqual(44);
  }

  try {
    await pair(desktop); await pair(phone);
    await desktop.getByRole("textbox", { name: "消息", exact: true }).fill("帮我构思一份示例报告");
    await desktop.getByRole("button", { name: "发送消息", exact: true }).click();

    for (const page of [desktop, phone]) {
      const form = page.getByRole("region", { name: "回答问题", exact: true });
      await expect(form).toBeVisible();
      await expect(form.locator(".question-progress")).toContainText("问题 1 / 4");
      await expect(form.locator(".question-progress")).toContainText("已回答 0 项");
      await expect(form.locator(".question-steps button")).toHaveText(["第 1 题", "第 2 题", "第 3 题", "第 4 题"]);
      await expect(form.locator(".question-steps")).not.toContainText(q1Prompt);
      await expect(form.getByRole("button", { name: `第 1 题：${q1Prompt}`, exact: true })).toHaveAttribute("aria-current", "step");
      await assertQuestionHeaderBodyAligned(page);
      await assertSingleRowSteps(page);
      // Touch targets: phone step pills stay >= 36px; footer buttons >= 40px on desktop and 44px on phone.
      const targetHeights = async (selector: string) => form.locator(selector).evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
      if (page === phone) expect(Math.min(...await targetHeights(".question-steps button"))).toBeGreaterThanOrEqual(36);
      expect(Math.min(...await targetHeights(".question-footer button"))).toBeGreaterThanOrEqual(page === phone ? 44 : 40);

      // Parsed option presentation: sleek title + recommended badge + muted description.
      const firstOption = form.locator(".question-option").first();
      await expect(firstOption.locator(".question-option-title")).toHaveText("中等篇幅");
      await expect(firstOption.locator(".question-recommended-badge")).toHaveText("推荐");
      await expect(firstOption.locator(".question-description")).toHaveText("约 1200 字，要点完整、便于快速阅读");
      await expect(firstOption).not.toContainText("(Recommended)");
      await expect(form.getByRole("radio", { name: q1Opt1, exact: true })).toBeVisible();

      // Compact Other textarea starts single-line (< 60px) and visible.
      const other = form.locator('textarea[name="q0_other"]');
      await expect(other).toBeVisible();
      const collapsedBox = (await other.boundingBox())!;
      expect(collapsedBox.height).toBeLessThan(60);

      // Readable primary CTA in light mode. Default Mono + warm-gray uses the accent's pale fill like every other primary button.
      const lightCta = await measureContrast(page, ".question-footer button.primary");
      expect(lightCta.textContrast).toBeGreaterThanOrEqual(4.5);

      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }

    // Capture desktop & mobile screenshots in light mode, dark mode, and Porcelain light.
    await desktop.locator(".rich-card.is-question-card").screenshot({ path: info.outputPath("agy-803-desktop-light.png"), animations: "disabled" });
    await phone.screenshot({ path: info.outputPath("agy-803-mobile-light.png"), animations: "disabled" });

    for (const [label, page] of [["desktop", desktop], ["mobile", phone]] as const) {
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await expect.poll(async () => (await measureContrast(page, ".question-footer button.primary")).surfaceContrast).toBeGreaterThanOrEqual(4.5);
      const darkCta = await measureContrast(page, ".question-footer button.primary");
      expect(darkCta.textContrast).toBeGreaterThanOrEqual(4.5);
      expect(darkCta.surfaceContrast).toBeGreaterThanOrEqual(4.5);
      if (label === "desktop") await page.locator(".rich-card.is-question-card").screenshot({ path: info.outputPath("agy-803-desktop-dark.png"), animations: "disabled" });
      else await page.screenshot({ path: info.outputPath("agy-803-mobile-dark.png"), animations: "disabled" });
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await expect.poll(async () => (await measureContrast(page, ".question-footer button.primary")).textContrast).toBeGreaterThanOrEqual(4.5);
    }

    await desktop.evaluate(() => { document.documentElement.dataset.palette = "white-violet"; });
    await expect.poll(async () => (await measureContrast(desktop, ".question-footer button.primary")).bg).not.toBe("rgb(17, 17, 17)");
    await desktop.locator(".rich-card.is-question-card").screenshot({ path: info.outputPath("agy-803-desktop-porcelain-light.png"), animations: "disabled" });
    await desktop.evaluate(() => { document.documentElement.dataset.palette = "mono"; });
    // Under Mono the question CTA follows the chosen accent exactly like the other primary buttons.
    // Compare the CTA with a plain primary button in the same footer (colours may be oklab()).
    const ctaVsPrimary = () => desktop.evaluate(() => {
      const footer = document.querySelector(".question-footer")!;
      const cta = getComputedStyle(footer.querySelector("button.question-primary")!);
      const probe = document.createElement("button");
      probe.type = "button"; probe.className = "primary"; probe.textContent = "probe";
      footer.appendChild(probe);
      const plain = getComputedStyle(probe);
      const result = { cta: `${cta.backgroundColor} / ${cta.color}`, primary: `${plain.backgroundColor} / ${plain.color}` };
      probe.remove();
      return result;
    });
    for (const accent of ["none", "warm-gray", "mist"] as const) {
      await desktop.evaluate((a) => { document.documentElement.dataset.monoAccent = a; }, accent);
      await expect.poll(async () => { const r = await ctaVsPrimary(); return r.cta === r.primary; }).toBe(true);
      const { cta } = await ctaVsPrimary();
      if (accent === "none") expect(cta.startsWith("rgb(17, 17, 17)")).toBe(true);
      else expect(cta.startsWith("rgb(17, 17, 17)")).toBe(false);
    }
    await desktop.evaluate(() => { document.documentElement.dataset.monoAccent = "warm-gray"; });

    // Check narrow 320px mobile width has zero horizontal overflow.
    await phone.setViewportSize({ width: 320, height: 844 });
    expect(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await phone.setViewportSize({ width: 390, height: 844 });

    // Answer all 4 questions on desktop, testing compact Other expansion, answered chip indicators, and exact payload delivery.
    const dForm = desktop.getByRole("region", { name: "回答问题", exact: true });
    await dForm.getByRole("radio", { name: q1Opt1, exact: true }).check();
    await expect(dForm.locator(".question-progress")).toContainText("已回答 1 项");
    await expect(dForm.getByRole("button", { name: `第 1 题：${q1Prompt}`, exact: true })).toHaveAttribute("data-answered", "true");
    await dForm.getByRole("button", { name: "下一题", exact: true }).click();

    // Step 2: expand compact Other textarea and enter custom answer.
    const q2Other = dForm.locator('textarea[name="q1_other"]');
    expect((await q2Other.boundingBox())!.height).toBeLessThan(60);
    await q2Other.fill("浅灰主色 + 少量蓝色点缀");
    expect((await q2Other.boundingBox())!.height).toBeGreaterThanOrEqual(70);
    await expect(dForm.locator(".question-custom.is-compact")).toHaveClass(/is-filled/);
    await desktop.locator(".rich-card.is-question-card").screenshot({ path: info.outputPath("agy-803-desktop-light-answered.png"), animations: "disabled" });
    await dForm.getByRole("button", { name: "下一题", exact: true }).click();

    // Step 3: multi-select options.
    await dForm.getByRole("checkbox", { name: q3Opt1, exact: true }).check();
    await dForm.getByRole("checkbox", { name: q3Opt2, exact: true }).check();
    await dForm.getByRole("button", { name: "下一题", exact: true }).click();

    // Step 4: answer final question and verify 4/4 answered state + single-row check chips on mobile too.
    await dForm.getByRole("radio", { name: q4Opt1, exact: true }).check();
    await expect(dForm.locator(".question-progress")).toContainText("已回答 4 项");
    await expect(dForm.locator(".question-progress-fill")).toHaveAttribute("data-complete", "true");

    // Verify all 4 answered chips still sit cleanly on one row at 390px phone width.
    const pForm = phone.getByRole("region", { name: "回答问题", exact: true });
    for (const [stepIndex, prompt, option] of [[0, q1Prompt, q1Opt1], [1, q2Prompt, q2Opt1], [2, q3Prompt, q3Opt1], [3, q4Prompt, q4Opt1]] as const) {
      await pForm.getByRole("button", { name: `第 ${stepIndex + 1} 题：${prompt}`, exact: true }).click();
      if (stepIndex === 2) await pForm.getByRole("checkbox", { name: option, exact: true }).check();
      else await pForm.getByRole("radio", { name: option, exact: true }).check();
    }
    await assertSingleRowSteps(phone);
    await phone.screenshot({ path: info.outputPath("agy-803-mobile-all-answered.png"), animations: "disabled" });

    // Submit on desktop and verify exact AGY wire payload.
    await dForm.getByRole("button", { name: "提交", exact: true }).click();
    for (const page of [desktop, phone]) {
      await expect(page.locator(".message-body").getByText("好的，已按你的 4 项选择开始构思示例报告。", { exact: true })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole("region", { name: "回答问题", exact: true })).toHaveCount(0);
    }
    expect(elicitationResult).toEqual({
      action: "accept",
      content: {
        q1: "1",
        q2_other: "浅灰主色 + 少量蓝色点缀",
        q3: ["1", "2"],
        q4: "1",
      },
    });
  } finally {
    await desktopContext.close().catch(() => {});
    await phoneContext.close().catch(() => {});
    await gateway.disconnect();
    await adapter.destroy();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("compact Other textarea prevents placeholder/iOS clipping, clears manual resize on collapse/step change, and handles blank headers cleanly (#805)", async ({ browser }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "question-805-regressions-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const desktopContext = await browser.newContext({ viewport: { width: 1024, height: 768 } });
  const phone = await context.newPage();
  const desktop = await desktopContext.newPage();
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','发布助手','fixture')");
    const chat = await hub.store.createConversation("owner", ["alpha"], "提问回归验证", "q-805-reg");
    const q1Prompt = "请选择发布通道";
    const q2Prompt = "确认回滚策略";
    const data: QuestionData = {
      version: 1,
      requestId: "req-805-reg",
      questions: [
        {
          header: "",
          question: q1Prompt,
          multiSelect: false,
          required: true,
          allowFreeText: true,
          input: { kind: "text", placeholder: "当てはまるものがない場合は回答を入力" },
          options: [{ label: "稳定版" }, { label: "预览版" }],
        },
        {
          header: "   ",
          question: q2Prompt,
          multiSelect: false,
          required: true,
          allowFreeText: true,
          input: { kind: "text", placeholder: "Something else? Write your answer" },
          options: [{ label: "自动回滚" }, { label: "人工确认" }],
        },
      ],
    };
    await hub.store.publishBotMessage("alpha", {
      conversationId: chat.id,
      blocks: [{
        type: "card",
        title: "2 个问题",
        layout: { direction: "vertical", padding: "12px 12px 12px 12px" },
        elements: [{
          type: "form",
          extra: { tarocub_questions: data },
          children: [{ type: "button", name: "askq_submit", actionId: "reg-answer", extra: { form_action_type: "submit" } }],
        }],
      }],
    });

    for (const page of [phone, desktop]) {
      await page.goto(hub.url);
      await preparePairing(page, hub);
      await page.getByRole("button", { name: "配对此设备", exact: true }).click();
      await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
      await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
      await waitForClientOnline(page);
      await showDisconnectedBots(page);
      await selectConversation(page, chat.title);
    }

    // 1. Blank/whitespace headers degrade cleanly: compact step chips, fallback aria-label/title, no empty focusable h3.
    const pForm = phone.getByRole("region", { name: "回答问题", exact: true });
    await expect(pForm).toBeVisible();
    await assertQuestionHeaderBodyAligned(phone);
    await expect(pForm.locator(".question-steps button")).toHaveText(["第 1 题", "第 2 题"]);
    const step1Btn = pForm.getByRole("button", { name: `第 1 题：${q1Prompt}`, exact: true });
    const step2Btn = pForm.getByRole("button", { name: `第 2 题：${q2Prompt}`, exact: true });
    await expect(step1Btn).toHaveAttribute("title", q1Prompt);
    await expect(step2Btn).toHaveAttribute("title", q2Prompt);
    await expect(pForm.locator("h3")).toHaveCount(0);
    await expect(pForm.getByRole("heading", { name: q1Prompt, exact: true })).toHaveCount(1);

    // 2. Japanese placeholder at 390px must stay single-line without vertical clipping.
    const jaMetrics = await pForm.locator('textarea[name="q0_other"]').evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        height: el.getBoundingClientRect().height,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        whiteSpace: style.whiteSpace,
        textOverflow: style.textOverflow,
      };
    });
    expect(jaMetrics.height).toBeLessThan(60);
    expect(jaMetrics.scrollHeight).toBeLessThanOrEqual(jaMetrics.clientHeight);
    expect(jaMetrics.whiteSpace).toBe("nowrap");
    expect(jaMetrics.textOverflow).toBe("ellipsis");
    await phone.screenshot({ path: info.outputPath("question-805-ja-mobile-390.png"), animations: "disabled" });

    // Switching to step 2 focuses the prompt heading (not an empty h3) and English placeholder at 320px does not clip.
    await step2Btn.click();
    await expect(pForm.locator("h3")).toHaveCount(0);
    await expect(pForm.getByRole("heading", { name: q2Prompt, exact: true })).toBeFocused();
    await phone.setViewportSize({ width: 320, height: 844 });
    const enMetrics = await pForm.locator('textarea[name="q1_other"]').evaluate((el) => ({
      height: el.getBoundingClientRect().height,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));
    expect(enMetrics.height).toBeLessThan(60);
    expect(enMetrics.scrollHeight).toBeLessThanOrEqual(enMetrics.clientHeight);
    await phone.setViewportSize({ width: 390, height: 844 });

    // 3. Simulated iOS >= 761px with fine pointer (16px textarea font floor) must not clip vertically.
    const dForm = desktop.getByRole("region", { name: "回答问题", exact: true });
    await expect(dForm).toBeVisible();
    await assertQuestionHeaderBodyAligned(desktop);
    await desktop.evaluate(() => { document.documentElement.dataset.platform = "ios"; });
    const iosMetrics = await dForm.locator('textarea[name="q0_other"]').evaluate((el) => ({
      fontSize: parseFloat(getComputedStyle(el).fontSize),
      height: el.getBoundingClientRect().height,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));
    expect(iosMetrics.fontSize).toBeGreaterThanOrEqual(16);
    expect(iosMetrics.height).toBeLessThan(60);
    expect(iosMetrics.scrollHeight).toBeLessThanOrEqual(iosMetrics.clientHeight);
    await desktop.evaluate(() => { delete document.documentElement.dataset.platform; });

    // 4. Manual vertical resize on expanded compact Other must reset on collapse (radio click) and step navigation.
    const dOther0 = dForm.locator('textarea[name="q0_other"]');
    await dOther0.focus();
    await expect(dForm.locator(".question-custom.is-compact")).toHaveClass(/is-expanded/);
    await dOther0.evaluate((el) => { el.style.height = "180px"; });
    expect((await dOther0.boundingBox())!.height).toBeGreaterThanOrEqual(175);

    // Selecting a radio option collapses the compact field and clears inline height.
    await dForm.getByRole("radio", { name: "稳定版", exact: true }).check();
    await expect(dForm.locator(".question-custom.is-compact")).not.toHaveClass(/is-expanded/);
    expect(await dOther0.evaluate((el) => el.style.height)).toBe("");
    expect((await dOther0.boundingBox())!.height).toBeLessThan(60);

    // Expanding, resizing, and navigating to step 2 must not leak inline height to step 2's collapsed textarea.
    await dOther0.focus();
    await dOther0.evaluate((el) => { el.style.height = "180px"; });
    expect((await dOther0.boundingBox())!.height).toBeGreaterThanOrEqual(175);
    await dForm.getByRole("button", { name: `第 2 题：${q2Prompt}`, exact: true }).click();
    const dOther1 = dForm.locator('textarea[name="q1_other"]');
    await expect(dForm.locator(".question-custom.is-compact")).not.toHaveClass(/is-expanded/);
    expect(await dOther1.evaluate((el) => el.style.height)).toBe("");
    expect((await dOther1.boundingBox())!.height).toBeLessThan(60);
  } finally {
    await context.close().catch(() => {});
    await desktopContext.close().catch(() => {});
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
