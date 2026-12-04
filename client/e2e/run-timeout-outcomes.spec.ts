import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { stopCoreConversation } from "../../src/core/card-actions.js";
import { buildCoreConversationKey } from "../../src/core/message-normalizer.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import type { GatewayChannel } from "../../src/gateway/channel.js";
import { attachGateway } from "../../src/gateway/service.js";
import { runBotMessagesCommand } from "../../src/host-cli/bot-messages.js";
import { LocalHostClient } from "../../src/host-cli/client.js";
import { initializeHost } from "../../src/host-cli/setup.js";
import { hashSecret } from "../../src/hub/auth.js";
import { HubServer } from "../../src/hub/server.js";
import { startHubControl } from "../../src/hub/service.js";
import { enterMobileChat, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { closeSettings, openSettings } from "./fixtures/settings.js";

const UI = {
  zh: {
    detailsBtn: "查看运行过程",
    closeDetailsBtn: "关闭运行过程",
    runtimeLimit: "已达运行时限",
    inactivity: "无响应已自动停止",
    cancelled: "已停止",
    failed: "运行失败",
    progressBanner: "停止前的最后进展（非最终结果）",
    continueHint: "在本对话",
    notRunningHint: "并未继续执行",
  },
  en: {
    detailsBtn: "View run details",
    closeDetailsBtn: "Close run details",
    runtimeLimit: "Stopped at runtime limit",
    inactivity: "Stopped due to inactivity",
    cancelled: "Stopped",
    failed: "Run failed",
    progressBanner: "Last progress update before stopping (not a final result)",
    continueHint: "this conversation",
    notRunningHint: "not still running",
  },
} as const;

async function pair(page: Page, hub: HubServer) {
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await waitForClientOnline(page);
}

test("delegated runtime limit, inactivity, manual stop, and failure stay distinct live, in RunDetails, on history reload, and in messages wait (zh & en)", async ({ browser }) => {
  test.setTimeout(90_000);
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of ["TAROBOT_ACTIVE_INSTANCE", "TAROBOT_INSTANCE", "TAROBOT_ACTIVE_STATE_DIR", "TAROBOT_STATE_DIR", "TAROBOT_MESSAGE_ID"]) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }

  const root = await mkdtemp(path.join(os.tmpdir(), "run-outcomes-ui-"));
  await initializeHost(root, "Local");
  const botDir = path.join(root, "bots", "receiver");
  await mkdir(botDir, { recursive: true });
  await writeFile(path.join(botDir, "config.json"), JSON.stringify({ engine: "antigravity", approvalMode: "bypass", locale: "zh" }));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  const control = await startHubControl(
    root,
    { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey },
    () => {},
    { enrollController: (value) => hub.enrollLocalController(value) },
  );

  const context = await browser.newContext({ viewport: { width: 1280, height: 844 }, locale: "zh-CN", serviceWorkers: "block" });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  let gateway: GatewayChannel | undefined;
  try {
    const client = await LocalHostClient.connect(root, { enroll: true });
    client.close();

    const senderSecret = randomBytes(32).toString("base64url");
    const receiverSecret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('sender','Sender',?,'codex')", [hashSecret(senderSecret)]);
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES('receiver','Receiver AGY',?,'antigravity')", [hashSecret(receiverSecret)]);
    await runBotMessagesCommand(root, "allow", { from: "Local/sender", bot: "receiver" });

    let scenario: "runtime_limit" | "inactivity" | "cancelled" | "failed" = "runtime_limit";
    let cancelReady!: () => void;
    let cancelKey = "";
    const cancelReadyPromise = new Promise<void>((resolve) => { cancelReady = resolve; });
    const runtime = createCoreServiceRuntime();

    gateway = await attachGateway({
      stateDir: botDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      secret: receiverSecret,
      botId: "receiver",
      engine: "antigravity",
      runtime,
      bridge: {
        handleAuthorizedMessage: async (input) => {
          if (scenario === "runtime_limit") {
            await input.onEngineEvent?.({ type: "tool_use", toolName: "run_command", toolUseId: "rl_1", toolInput: { CommandLine: "npm test" } });
            await input.onEngineEvent?.({ type: "tool_result", toolUseId: "rl_1", output: "ok" });
            const progress = "Completed step 1 and 2. Next I will verify PR #18.";
            await input.onEngineEvent?.({ type: "assistant_text", text: progress, delta: false });
            await input.onProgress?.(progress);
            throw new Error("Antigravity ACP turn timed out after 1 minutes");
          }
          if (scenario === "inactivity") {
            const progress = "Checked 3 files; waiting on downstream worker output.";
            await input.onEngineEvent?.({ type: "assistant_text", text: progress, delta: false });
            await input.onProgress?.(progress);
            throw new Error("Antigravity ACP turn became inactive after 30 minutes");
          }
          if (scenario === "cancelled") {
            cancelKey = input.conversationKey ?? buildCoreConversationKey(String(input.chatId));
            const progress = "Halfway through manual-stop audit.";
            await input.onEngineEvent?.({ type: "assistant_text", text: progress, delta: false });
            await input.onProgress?.(progress);
            cancelReady();
            await new Promise<void>((resolve) => {
              if (input.abortSignal?.aborted) { resolve(); return; }
              input.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
            });
            throw new Error("Task was stopped by user");
          }
          throw new Error("Upstream API 500 Internal Server Error");
        },
      },
    });

    const taskFile = path.join(root, "delegated.txt");
    await writeFile(taskFile, "Run delegated verification batch.");

    // 1. Runtime limit on delegated message
    scenario = "runtime_limit";
    const sentLimit: any = await runBotMessagesCommand(root, "send", {
      to: "Local/receiver",
      "source-bot": "sender",
      "text-file": taskFile,
      "request-id": "req_rl_ui",
    });
    const to = `${sentLimit.hostId}/${sentLimit.botId}/${sentLimit.conversationId}`;
    const waitLimit: any = await runBotMessagesCommand(root, "wait", { to, message: sentLimit.messageId, "source-bot": "sender", timeout: "10" });
    expect(waitLimit).toMatchObject({ status: "completed", replyReceived: true, turnOutcome: "runtime_limit", limitMinutes: 1 });

    // 2. Inactivity timeout on delegated message
    scenario = "inactivity";
    const sentIdle: any = await runBotMessagesCommand(root, "send", {
      to,
      "source-bot": "sender",
      "text-file": taskFile,
      "request-id": "req_idle_ui",
    });
    const waitIdle: any = await runBotMessagesCommand(root, "wait", { to, message: sentIdle.messageId, "source-bot": "sender", timeout: "10" });
    expect(waitIdle).toMatchObject({ status: "completed", replyReceived: true, turnOutcome: "inactivity_timeout", limitMinutes: 30 });

    // 3. Manual stop on delegated message
    scenario = "cancelled";
    const sentCancel: any = await runBotMessagesCommand(root, "send", {
      to,
      "source-bot": "sender",
      "text-file": taskFile,
      "request-id": "req_cancel_ui",
    });
    await cancelReadyPromise;
    await stopCoreConversation(runtime, cancelKey);
    const waitCancel: any = await runBotMessagesCommand(root, "wait", { to, message: sentCancel.messageId, "source-bot": "sender", timeout: "10" });
    expect(waitCancel).toMatchObject({ status: "completed", replyReceived: true, turnOutcome: "cancelled" });

    // 4. Genuine engine failure before output
    scenario = "failed";
    const sentFailed: any = await runBotMessagesCommand(root, "send", {
      to,
      "source-bot": "sender",
      "text-file": taskFile,
      "request-id": "req_fail_ui",
    });
    const waitFailed: any = await runBotMessagesCommand(root, "wait", { to, message: sentFailed.messageId, "source-bot": "sender", timeout: "10" });
    expect(waitFailed).toMatchObject({ status: "completed", replyReceived: true, turnOutcome: "failed" });

    // Open the exact delegated collaboration chat in Chromium and assert live + RunDetails + reloaded history in BOTH zh and en.
    const convRow = await hub.store.db.get<{ title: string }>("SELECT title FROM conversations WHERE id=?", [sentLimit.conversationId]);
    const convTitle = convRow?.title ?? sentLimit.conversationName;
    await pair(page, hub);
    await enterMobileChat(page, convTitle);

    const assertAllFourCards = async (locale: keyof typeof UI) => {
      const L = UI[locale];
      const limitCard = page.locator(".native-run[data-outcome='runtime_limit']");
      await expect(limitCard).toHaveCount(1);
      await expect(limitCard).toHaveAttribute("data-phase", "interrupted");
      await expect(limitCard.locator(".native-run-status")).toContainText(L.runtimeLimit);
      await expect(limitCard.locator(".native-run-status")).not.toContainText(L.failed);
      await expect(limitCard.locator(".run-progress-label")).toHaveText(L.progressBanner);
      await expect(limitCard.locator(".native-run-prose")).toContainText("Completed step 1 and 2. Next I will verify PR #18.");
      await expect(limitCard.locator(".run-stop-notice")).toContainText(L.continueHint);
      await expect(limitCard.locator(".run-stop-notice")).toContainText(L.notRunningHint);
      // Stop notice is NOT duplicated inside prose.
      await expect(limitCard.locator(".native-run-prose")).not.toContainText(L.notRunningHint);

      const idleCard = page.locator(".native-run[data-outcome='inactivity_timeout']");
      await expect(idleCard).toHaveCount(1);
      await expect(idleCard).toHaveAttribute("data-phase", "interrupted");
      await expect(idleCard.locator(".native-run-status")).toContainText(L.inactivity);
      await expect(idleCard.locator(".native-run-status")).not.toContainText(L.failed);
      await expect(idleCard.locator(".run-progress-label")).toHaveText(L.progressBanner);
      await expect(idleCard.locator(".native-run-prose")).toContainText("Checked 3 files; waiting on downstream worker output.");
      await expect(idleCard.locator(".run-stop-notice")).toContainText(L.continueHint);

      const cancelCard = page.locator(".native-run[data-outcome='cancelled']");
      await expect(cancelCard).toHaveCount(1);
      await expect(cancelCard).toHaveAttribute("data-phase", "stopped");
      await expect(cancelCard.locator(".native-run-status")).toContainText(L.cancelled);
      await expect(cancelCard.locator(".run-progress-label")).toHaveText(L.progressBanner);
      await expect(cancelCard.locator(".native-run-prose")).toContainText("Halfway through manual-stop audit.");

      const failedCard = page.locator(".native-run[data-phase='error']");
      await expect(failedCard).toHaveCount(1);
      await expect(failedCard.locator(".native-run-status")).toContainText(L.failed);

      // Verify RunDetails modal on the runtime_limit card also displays runtime limit (NOT Run failed).
      await limitCard.getByRole("button", { name: L.detailsBtn, exact: true }).click();
      await expect(page.locator(".run-details-phase")).toContainText(L.runtimeLimit);
      await expect(page.locator(".run-details-phase")).not.toContainText(L.failed);
      await page.getByRole("button", { name: L.closeDetailsBtn }).click();
    };

    // 1. Verify Chinese live and after full page reload (revisited history).
    await assertAllFourCards("zh");
    await page.reload();
    await waitForClientOnline(page);
    await enterMobileChat(page, convTitle);
    await assertAllFourCards("zh");

    // 2. Switch UI to English and verify live + RunDetails + full page reload (revisited history).
    await openSettings(page);
    await page.locator("#language").selectOption("en");
    await closeSettings(page, true);
    await assertAllFourCards("en");
    await page.reload();
    await waitForClientOnline(page);
    await enterMobileChat(page, convTitle);
    await assertAllFourCards("en");

    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await gateway?.disconnect();
    await control();
    await hub.close();
    await rm(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
