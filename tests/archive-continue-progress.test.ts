import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EngineTurnCancelledError } from "../src/codex/adapter.js";
import { blocksText, type CardElement, type Message } from "../src/client-protocol/index.js";
import { nativeRun } from "../src/client-protocol/run.js";
import { handleCoreCardAction, renderCoreConversationStop, stopCoreConversation } from "../src/core/card-actions.js";
import { sendTrackedCoreChoiceCard } from "../src/core/delivery.js";
import { renderCoreArchiveSummaryCard } from "../src/core/files.js";
import { createCoreRunCardController } from "../src/core/message-handler.js";
import { stableCoreNumericId } from "../src/core/message-normalizer.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike, CoreChannelLike } from "../src/core/types.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { attachGateway } from "../src/gateway/service.js";
import { hashSecret } from "../src/hub/auth.js";
import { RunJournal } from "../src/hub/run-journal.js";
import { HubServer } from "../src/hub/server.js";
import { FileWorkflowStore } from "../src/state/file-workflow-store.js";
import { UsageStore } from "../src/state/usage-store.js";
import { deferred } from "./helpers/deferred.js";

let root: string;
let stateDir: string;
let hub: HubServer;
let gateway: GatewayChannel | undefined;
let secret: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "archive-continue-progress-"));
  stateDir = path.join(root, "instance");
  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "claude", locale: "en" }));
  hub = await HubServer.start({ stateDir: path.join(root, "hub") });
  secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','Alpha',?)", [hashSecret(secret)]);
});

afterEach(async () => {
  await gateway?.disconnect();
  gateway = undefined;
  await hub.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

const until = async (check: () => Promise<boolean>, timeoutMs = 10_000) => {
  const end = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > end) throw new Error("archive_continue_progress_timeout");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const options = () => ({
  stateDir,
  botId: "alpha",
  secret,
  engine: "claude" as const,
  url: hub.instanceUrl.replace("http", "ws") + "/instance",
});

function buttons(message: Message): CardElement[] {
  const walk = (elements: CardElement[]): CardElement[] => elements.flatMap((item) => [item, ...walk(item.children ?? [])]);
  return message.blocks.flatMap((block) => (block.type === "card" ? walk(block.elements).filter((el) => el.type === "button") : []));
}

function buttonValue({ value }: CardElement, key: string) {
  return value && typeof value === "object" && !Array.isArray(value) ? value[key] : undefined;
}

async function tap(message: Message, button: CardElement, receiptId: string, values: Record<string, string> = {}) {
  return gateway!.transport.onCall!("interaction", {
    receiptId,
    conversationId: message.conversationId,
    messageId: message.id,
    userId: "owner",
    actionId: button.actionId!,
    value: button.value ?? {},
    values,
  });
}

function findRunCards(messages: Message[]): Message[] {
  return messages.filter((message) => message.blocks.some((block) => block.type === "card" && Boolean(nativeRun(block))));
}

function getRunMeta(message: Message) {
  for (const block of message.blocks) {
    if (block.type === "card") {
      const run = nativeRun(block);
      if (run) return run;
    }
  }
  return undefined;
}

async function createAwaitingArchiveCard(
  runtime: ReturnType<typeof createCoreServiceRuntime>,
  conversationId: string,
  uploadId: string,
): Promise<{ conversationKey: string; card: Message; store: FileWorkflowStore }> {
  const conversationKey = `lark:${conversationId}`;
  const now = new Date().toISOString();
  const store = new FileWorkflowStore(stateDir);
  const extractedPath = path.join(stateDir, "workspace", `archive-${uploadId}`);
  await mkdir(extractedPath, { recursive: true });
  await writeFile(path.join(extractedPath, "summary.txt"), "Extracted archive fixture contents\n");
  await store.append({
    uploadId,
    chatId: stableCoreNumericId(conversationKey),
    userId: stableCoreNumericId("user:gwuser_owner"),
    kind: "archive",
    status: "awaiting_continue",
    sourceFiles: [],
    derivedFiles: [],
    summary: "Fixture archive awaiting continuation",
    extractedPath,
    createdAt: now,
    updatedAt: now,
  });
  const summaryCard = renderCoreArchiveSummaryCard({
    data: {
      archiveName: `${uploadId}.zip`,
      fileCount: 1,
      keyFiles: ["summary.txt"],
      topExtensions: [[".txt", 1]],
      treeLines: ["summary.txt"],
    },
    uploadId,
    conversationKey,
    bridgeChatType: "private",
    locale: "en",
  });
  await sendTrackedCoreChoiceCard({
    channel: gateway!,
    runtime,
    chatId: conversationId,
    card: summaryCard,
    fallbackText: "Archive summary",
    locale: "en",
  });
  const snap = await hub.store.snapshot("owner", conversationId);
  const card = snap.messages.find((m) => buttons(m).some((b) => buttonValue(b, "cctb_lark") === "continue_archive"))!;
  return { conversationKey, card, store };
}

it("shows live running state and process steps during archive continuation and finishes in place", async () => {
  const gate = deferred<void>();
  let onEvent: Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0]["onEngineEvent"];
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async (input) => {
    onEvent = input.onEngineEvent;
    await onEvent?.({ type: "thinking", text: "Inspecting extracted archive structure" });
    await onEvent?.({ type: "tool_use", toolName: "Read", toolInput: { file_path: "summary.txt" } });
    await onEvent?.({ type: "tool_result", toolName: "Read", output: "Extracted archive fixture contents" });
    await onEvent?.({ type: "tool_use", toolName: "Bash", toolInput: { command: "wc -l summary.txt" } });
    await gate.promise;
    await onEvent?.({ type: "tool_result", toolName: "Bash", output: "1 summary.txt" });
    await onEvent?.({ type: "assistant_text", text: "Archive analysis complete: found 1 summary file." });
    return { text: "Archive analysis complete: found 1 summary file." };
  });
  const runtime = createCoreServiceRuntime();
  gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Archive live progress", "archive_live");
  const { conversationKey, card, store } = await createAwaitingArchiveCard(runtime, c.id, "upload_live_progress");

  await tap(card, buttons(card)[0]!, "tap_live_progress");

  let liveRunCard!: Message;
  await until(async () => {
    const snap = await hub.store.snapshot("owner", c.id);
    const runs = findRunCards(snap.messages);
    if (runs.length !== 1) return false;
    const run = getRunMeta(runs[0]!);
    if (!run || !["working", "thinking", "answering"].includes(run.phase)) return false;
    if (run.count < 2) return false;
    liveRunCard = runs[0]!;
    return true;
  });

  // Archive continuation card settled without keeping live buttons, and live progress is visible before completion.
  const midSnap = await hub.store.snapshot("owner", c.id);
  const settledArchiveCard = midSnap.messages.find((m) => m.id === card.id)!;
  expect(buttons(settledArchiveCard)).toHaveLength(0);
  expect(liveRunCard.replyTo).toBe(card.id);
  expect(runtime.activeRuns.get(conversationKey)?.hasRunCard).toBe(true);
  const liveRun = getRunMeta(liveRunCard)!;
  expect(liveRun.id).toBeTruthy();
  expect(liveRun.current?.kind).toBe("tool");
  expect(liveRun.current?.name).toBe("Bash");

  const journal = new RunJournal(hub.store);
  let page = await journal.read("owner", liveRunCard.id, 0);
  await until(async () => {
    page = await journal.read("owner", liveRunCard.id, 0);
    return page.entries.some((entry) => entry.kind === "tool" && entry.name === "Read")
      && page.entries.some((entry) => entry.kind === "tool" && entry.name === "Bash");
  });
  expect(page.entries.some((entry) => entry.kind === "thinking")).toBe(true);

  gate.resolve();
  await until(async () => {
    const snap = await hub.store.snapshot("owner", c.id);
    const updated = snap.messages.find((m) => m.id === liveRunCard.id);
    return getRunMeta(updated!)?.phase === "done" && !runtime.chatQueue.isBusy(conversationKey);
  });

  const finalSnap = await hub.store.snapshot("owner", c.id);
  const runCards = findRunCards(finalSnap.messages);
  expect(runCards).toHaveLength(1);
  expect(runCards[0]!.id).toBe(liveRunCard.id);
  expect(blocksText(runCards[0]!.blocks)).toContain("Archive analysis complete: found 1 summary file.");
  // Final answer lives on the run card with no duplicate plain-text message.
  const duplicateText = finalSnap.messages.filter(
    (m) => m.id !== liveRunCard.id && blocksText(m.blocks).includes("Archive analysis complete: found 1 summary file."),
  );
  expect(duplicateText).toHaveLength(0);
  expect((await store.find("upload_live_progress"))?.status).toBe("completed");
  expect(runtime.activeRuns.size).toBe(0);
});

it("delivers final reply attachments without duplicating prose on archive continuation", async () => {
  const workspace = path.join(stateDir, "workspace");
  await mkdir(workspace, { recursive: true });
  const reportFile = path.join(workspace, "archive-report.txt");
  await writeFile(reportFile, "Archive findings payload");

  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async (input) => {
    await input.onEngineEvent?.({ type: "tool_use", toolName: "Write", toolInput: { file_path: reportFile } });
    await input.onEngineEvent?.({ type: "tool_result", toolName: "Write", output: "ok" });
    return { text: `Report generated.\n[send-file:${reportFile}]` };
  });
  const runtime = createCoreServiceRuntime();
  gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Archive file delivery", "archive_file");
  const { conversationKey, card, store } = await createAwaitingArchiveCard(runtime, c.id, "upload_file_delivery");

  await tap(card, buttons(card)[0]!, "tap_file_delivery");
  await until(async () => {
    const snap = await hub.store.snapshot("owner", c.id);
    const runs = findRunCards(snap.messages);
    return runs.length === 1 && getRunMeta(runs[0]!)?.phase === "done" && !runtime.chatQueue.isBusy(conversationKey);
  });

  const snap = await hub.store.snapshot("owner", c.id);
  const runCards = findRunCards(snap.messages);
  expect(runCards).toHaveLength(1);
  expect(blocksText(runCards[0]!.blocks)).toContain("Report generated.");
  expect(blocksText(runCards[0]!.blocks)).not.toContain("[send-file:");

  const fileMessages = snap.messages.filter((m) => m.blocks.some((b) => b.type === "file"));
  expect(fileMessages).toHaveLength(1);
  const fileBlock = fileMessages[0]!.blocks.find((b) => b.type === "file")!;
  expect(await gateway.downloadResource!(fileBlock.attachmentId)).toEqual(Buffer.from("Archive findings payload"));
  const textDuplicates = snap.messages.filter(
    (m) => m.id !== runCards[0]!.id && blocksText(m.blocks).includes("Report generated."),
  );
  expect(textDuplicates).toHaveLength(0);
  expect((await store.find("upload_file_delivery"))?.status).toBe("completed");
});

it("preserves approval cards, AskUserQuestion cards, and async question cards during archive continuation", async () => {
  const approvalRecorded = vi.fn();
  const questionRecorded = vi.fn();
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async (input) => {
    await input.onEngineEvent?.({ type: "tool_use", toolName: "Read", toolInput: { file_path: "summary.txt" } });
    const approval = await input.onApprovalRequest!({
      engine: "claude",
      toolName: "Bash",
      toolInput: { command: "echo archive-check" },
    });
    approvalRecorded(approval);

    const answer = await input.onApprovalRequest!({
      engine: "claude",
      toolName: "AskUserQuestion",
      toolInput: {
        questions: [{
          question: "Which archive format should be exported?",
          header: "Export",
          options: [{ label: "Markdown" }, { label: "CSV" }],
        }],
      },
    });
    questionRecorded(answer);

    await input.onEngineEvent?.({
      type: "user_input_request",
      toolName: "request_user_input_async",
      requestId: "async_archive_q1",
      toolInput: {
        questions: [{
          question: "Include hidden files?",
          header: "Hidden",
          options: [{ label: "No" }, { label: "Yes" }],
        }],
      },
    });

    return { text: "Archive interactive flow finished." };
  });

  const runtime = createCoreServiceRuntime();
  gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Archive interactive", "archive_interactive");
  const { conversationKey, card, store } = await createAwaitingArchiveCard(runtime, c.id, "upload_interactive");

  await tap(card, buttons(card)[0]!, "tap_interactive");

  // 1. Tool approval card + waiting_approval phase on the live run card.
  let approvalCard!: Message;
  await until(async () => {
    const snap = await hub.store.snapshot("owner", c.id);
    const runs = findRunCards(snap.messages);
    const pending = snap.messages.find((m) => buttons(m).some((b) => buttonValue(b, "decision") === "allow_once"));
    if (!pending || runs.length < 1 || getRunMeta(runs[0]!)?.phase !== "waiting_approval") return false;
    approvalCard = pending;
    return true;
  });
  const allowBtn = buttons(approvalCard).find((b) => buttonValue(b, "decision") === "allow_once")!;
  await tap(approvalCard, allowBtn, "approve_archive_bash");

  // 2. AskUserQuestion card + waiting_answer phase on the live run card.
  let questionCard!: Message;
  await until(async () => {
    const snap = await hub.store.snapshot("owner", c.id);
    const runs = findRunCards(snap.messages);
    const pending = snap.messages.find((m) => buttons(m).some((b) => b.name === "askq_submit"));
    if (!pending || runs.length < 1 || getRunMeta(runs[0]!)?.phase !== "waiting_answer") return false;
    questionCard = pending;
    return true;
  });
  const submitBtn = buttons(questionCard).find((b) => b.name === "askq_submit")!;
  await tap(questionCard, submitBtn, "answer_archive_question", { q0: "0" });

  await until(async () => !runtime.chatQueue.isBusy(conversationKey));

  expect(approvalRecorded).toHaveBeenCalledWith(expect.objectContaining({ behavior: "allow", scope: "once" }));
  expect(questionRecorded).toHaveBeenCalledWith(expect.objectContaining({ behavior: "allow" }));

  const snap = await hub.store.snapshot("owner", c.id);
  // Final answer delivered on the run card (possibly continuation segment after AskUserQuestion split).
  const runCards = findRunCards(snap.messages);
  expect(runCards.length).toBeGreaterThanOrEqual(1);
  expect(runCards.some((m) => getRunMeta(m)?.phase === "done" && blocksText(m.blocks).includes("Archive interactive flow finished."))).toBe(true);
  // Async user_input_request question card was delivered unchanged.
  expect(snap.messages.some((m) => blocksText(m.blocks).includes("Include hidden files?"))).toBe(true);
  expect((await store.find("upload_interactive"))?.status).toBe("completed");
});

it("preserves background-task notifications during archive continuation", async () => {
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async (input) => {
    await input.onEngineEvent?.({ type: "tool_use", toolName: "Read", toolInput: { file_path: "summary.txt" } });
    await input.onEngineEvent?.({
      type: "task_notification",
      taskId: "bg_archive_1",
      status: "completed",
      summary: "Background checksum finished",
      text: "SHA-256 matched for all 12 entries.",
    });
    return { text: "Main archive summary ready." };
  });
  const runtime = createCoreServiceRuntime();
  gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Archive bg notice", "archive_bg");
  const { conversationKey, card, store } = await createAwaitingArchiveCard(runtime, c.id, "upload_bg_notice");

  await tap(card, buttons(card)[0]!, "tap_bg_notice");
  await until(async () => !runtime.chatQueue.isBusy(conversationKey));

  const snap = await hub.store.snapshot("owner", c.id);
  const runCards = findRunCards(snap.messages);
  expect(runCards).toHaveLength(1);
  expect(getRunMeta(runCards[0]!)?.phase).toBe("done");
  expect(blocksText(runCards[0]!.blocks)).toContain("Main archive summary ready.");
  // Background-task notification delivered separately unchanged.
  const bgMessages = snap.messages.filter((m) => m.id !== runCards[0]!.id && blocksText(m.blocks).includes("SHA-256 matched for all 12 entries."));
  expect(bgMessages).toHaveLength(1);
  expect((await store.find("upload_bg_notice"))?.status).toBe("completed");
});

it("keeps /stop behaviour intact while settling the archive run card to interrupted without duplicate error text", async () => {
  let aborted = false;
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async (input) => {
    await input.onEngineEvent?.({ type: "tool_use", toolName: "Bash", toolInput: { command: "long-archive-scan" } });
    return await new Promise((_resolve, reject) => {
      input.abortSignal?.addEventListener("abort", () => {
        aborted = true;
        reject(new EngineTurnCancelledError("stopped by user"));
      }, { once: true });
    });
  });
  const runtime = createCoreServiceRuntime();
  gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Archive stop", "archive_stop");
  const { conversationKey, card, store } = await createAwaitingArchiveCard(runtime, c.id, "upload_stop");

  await tap(card, buttons(card)[0]!, "tap_stop");

  let liveRunCard!: Message;
  await until(async () => {
    const snap = await hub.store.snapshot("owner", c.id);
    const runs = findRunCards(snap.messages);
    if (runs.length !== 1) return false;
    const run = getRunMeta(runs[0]!);
    if (!run || !["working", "thinking"].includes(run.phase) || run.count < 1) return false;
    liveRunCard = runs[0]!;
    return true;
  });

  const stopResult = await stopCoreConversation(runtime, conversationKey, stateDir, undefined, "en");
  expect(stopResult.active?.hasRunCard).toBe(true);
  // Because the archive turn owns a live run card, /stop skips the redundant plain-text "Stopped." message.
  expect(renderCoreConversationStop(stopResult, "en")).toBeUndefined();

  await until(async () => {
    const snap = await hub.store.snapshot("owner", c.id);
    const updated = snap.messages.find((m) => m.id === liveRunCard.id);
    return getRunMeta(updated!)?.phase === "stopped" && !runtime.chatQueue.isBusy(conversationKey);
  });

  expect(aborted).toBe(true);
  expect(runtime.activeRuns.size).toBe(0);
  expect((await store.find("upload_stop"))?.status).toBe("failed");

  const finalSnap = await hub.store.snapshot("owner", c.id);
  const runCards = findRunCards(finalSnap.messages);
  expect(runCards).toHaveLength(1);
  // Only the original archive card + the interrupted run card exist; no extra fallback error message.
  expect(finalSnap.messages.map((m) => m.id).sort()).toEqual([card.id, liveRunCard.id].sort());
});

it("does not create a run card when the archive is no longer awaiting continuation", async () => {
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async () => ({ text: "unused" }));
  const runtime = createCoreServiceRuntime();
  gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Archive expired", "archive_expired");
  const conversationKey = `lark:${c.id}`;
  const sent = await gateway.send(c.id, {
    card: {
      schema: "2.0",
      body: {
        elements: [{
          tag: "button",
          text: { tag: "plain_text", content: "Continue Analysis" },
          value: {
            cctb_lark: "continue_archive",
            conversationKey,
            bridgeChatType: "private",
            uploadId: "upload_missing_712",
          },
        }],
      },
    },
  });
  const card = (await hub.store.snapshot("owner", c.id)).messages.find((m) => m.id === sent.messageId)!;
  await tap(card, buttons(card)[0]!, "tap_missing_archive");
  await until(async () => {
    const snap = await hub.store.snapshot("owner", c.id);
    return snap.messages.length >= 2 && !runtime.chatQueue.isBusy(conversationKey);
  });

  const snap = await hub.store.snapshot("owner", c.id);
  expect(engine).not.toHaveBeenCalled();
  expect(findRunCards(snap.messages)).toHaveLength(0);
});

it("settles the archive run card to an error card when the engine fails", async () => {
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async (input) => {
    await input.onEngineEvent?.({ type: "tool_use", toolName: "Read", toolInput: { file_path: "summary.txt" } });
    throw new Error("synthetic archive engine failure");
  });
  const runtime = createCoreServiceRuntime();
  gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Archive error", "archive_error");
  const { conversationKey, card, store } = await createAwaitingArchiveCard(runtime, c.id, "upload_engine_err");

  await tap(card, buttons(card)[0]!, "tap_engine_err");
  await until(async () => !runtime.chatQueue.isBusy(conversationKey));

  const snap = await hub.store.snapshot("owner", c.id);
  const runCards = findRunCards(snap.messages);
  expect(runCards).toHaveLength(1);
  expect(getRunMeta(runCards[0]!)?.phase).toBe("error");
  // Error is displayed on the run card with no extra plain-text error message.
  expect(snap.messages.map((m) => m.id).sort()).toEqual([card.id, runCards[0]!.id].sort());
  expect((await store.find("upload_engine_err"))?.status).toBe("failed");
});

it("settles the archive run card to idle-timeout and runtime-limit cards on adapter timeout errors", async () => {
  for (const [label, message, expectedFragment] of [
    ["idle_timeout", "Turn inactive after 15 minutes", "15"],
    ["runtime_limit", "Turn timed out after 30 minutes", "30"],
  ] as const) {
    const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async (input) => {
      await input.onEngineEvent?.({ type: "tool_use", toolName: "Bash", toolInput: { command: "scan" } });
      throw new Error(message);
    });
    const runtime = createCoreServiceRuntime();
    gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine } });
    const c = await hub.store.createConversation("owner", ["alpha"], `Archive ${label}`, `archive_${label}`);
    const uploadId = `upload_${label}`;
    const { conversationKey, card, store } = await createAwaitingArchiveCard(runtime, c.id, uploadId);

    await tap(card, buttons(card)[0]!, `tap_${label}`);
    await until(async () => !runtime.chatQueue.isBusy(conversationKey));

    const snap = await hub.store.snapshot("owner", c.id);
    const runCards = findRunCards(snap.messages);
    expect(runCards).toHaveLength(1);
    expect(getRunMeta(runCards[0]!)?.phase).toBe("interrupted");
    expect(blocksText(runCards[0]!.blocks)).toContain(expectedFragment);
    expect(snap.messages.map((m) => m.id).sort()).toEqual([card.id, runCards[0]!.id].sort());
    expect((await store.find(uploadId))?.status).toBe("failed");

    await gateway.disconnect();
    gateway = undefined;
  }
});

it("records usage and marks post-engine delivery failure instead of engine failure when delivery or settlePendingSplits fails", async () => {
  // 1. Missing attachment marker after engine completion: delivery fails post-engine, prose + usage are preserved.
  const missingFile = path.join(stateDir, "workspace", "missing-report.pdf");
  const engineMissing = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async (input) => {
    await input.onEngineEvent?.({ type: "tool_use", toolName: "Read", toolInput: { file_path: "summary.txt" } });
    return {
      text: `Summary produced before delivery.\n[send-file:${missingFile}]`,
      usage: { inputTokens: 120, outputTokens: 45, cachedTokens: 10, costUsd: 0.012 },
    };
  });
  const runtime1 = createCoreServiceRuntime();
  gateway = await attachGateway({ ...options(), runtime: runtime1, bridge: { handleAuthorizedMessage: engineMissing } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Archive delivery fail", "archive_delivery_fail");
  const { conversationKey, card, store } = await createAwaitingArchiveCard(runtime1, c.id, "upload_delivery_fail");

  await tap(card, buttons(card)[0]!, "tap_delivery_fail");
  await until(async () => !runtime1.chatQueue.isBusy(conversationKey));

  const snap = await hub.store.snapshot("owner", c.id);
  const runCards = findRunCards(snap.messages);
  expect(runCards).toHaveLength(1);
  expect(getRunMeta(runCards[0]!)?.phase).toBe("error");
  expect(blocksText(runCards[0]!.blocks)).toContain("Summary produced before delivery.");
  expect((await store.find("upload_delivery_fail"))?.status).toBe("failed");
  const totals1 = await new UsageStore(stateDir).load();
  expect(totals1.totalInputTokens).toBe(120);
  expect(totals1.totalOutputTokens).toBe(45);

  // 2. If settlePendingSplits() throws after engine returns, usage is STILL recorded and failDelivery (not fail) runs.
  const uploadId2 = "upload_settle_throw";
  const extractedPath = path.join(stateDir, "workspace", `archive-${uploadId2}`);
  await mkdir(extractedPath, { recursive: true });
  await writeFile(path.join(extractedPath, "summary.txt"), "Fixture\n");
  const convKey2 = "lark:chat_settle_throw";
  const now = new Date().toISOString();
  await store.append({
    uploadId: uploadId2,
    chatId: stableCoreNumericId(convKey2),
    userId: stableCoreNumericId("user:u_owner"),
    kind: "archive",
    status: "awaiting_continue",
    sourceFiles: [],
    derivedFiles: [],
    summary: "Settle throw fixture",
    extractedPath,
    createdAt: now,
    updatedAt: now,
  });
  const failCalls: string[] = [];
  const failDeliveryCalls: Array<{ answer: string; detail: string }> = [];
  const runtime2 = createCoreServiceRuntime();
  const fakeChannel: CoreChannelLike = {
    send: vi.fn(async () => ({ messageId: "msg_sent" })),
    stream: vi.fn(async () => ({ messageId: "msg_stream" })),
    updateCard: vi.fn(async () => undefined),
    downloadResource: vi.fn(async () => { throw new Error("Unexpected resource download"); }),
  };
  await handleCoreCardAction({
    channel: fakeChannel,
    runtime: runtime2,
    stateDir,
    bridge: {
      handleAuthorizedMessage: async () => ({
        text: "Final prose before settle crash.",
        usage: { inputTokens: 80, outputTokens: 20, cachedTokens: 0, costUsd: 0.008 },
      }),
    },
    createRunCard: () => ({
      setPhase: () => undefined,
      beginAnswerAttempt: () => undefined,
      onEvent: async () => undefined,
      settlePendingSplits: async () => { throw new Error("split_flush_failed"); },
      resolveFinalText: (text: string) => text,
      beginDelivery: async () => ({ shown: true }),
      finish: async () => ({ shown: true }),
      failDelivery: async (answer: string, detail: string) => { failDeliveryCalls.push({ answer, detail }); },
      fail: async (err: string) => { failCalls.push(err); return "error" as const; },
      interrupt: async () => undefined,
      idleTimeout: async () => undefined,
      runtimeLimit: async () => undefined,
      cancel: async () => undefined,
    }) as unknown as ReturnType<typeof createCoreRunCardController>,
    event: {
      messageId: "card_settle_throw",
      chatId: "chat_settle_throw",
      operator: { openId: "u_owner" },
      action: {
        value: {
          cctb_lark: "continue_archive",
          conversationKey: convKey2,
          bridgeChatType: "private",
          uploadId: uploadId2,
        },
      },
    },
  });
  await until(async () => !runtime2.chatQueue.isBusy(convKey2));
  expect(failCalls).toEqual([]);
  expect(failDeliveryCalls).toHaveLength(1);
  expect(failDeliveryCalls[0]!.answer).toContain("Final prose before settle crash.");
  const totals2 = await new UsageStore(stateDir).load();
  expect(totals2.totalInputTokens).toBe(200);
  expect(totals2.totalOutputTokens).toBe(65);
});

it("splits long archive continuation answers into continuation cards when card chunking applies", async () => {
  const uploadId = "upload_long_overflow";
  const convKey = "lark:chat_long_overflow";
  const extractedPath = path.join(stateDir, "workspace", `archive-${uploadId}`);
  await mkdir(extractedPath, { recursive: true });
  await writeFile(path.join(extractedPath, "summary.txt"), "Fixture\n");
  const now = new Date().toISOString();
  const store = new FileWorkflowStore(stateDir);
  await store.append({
    uploadId,
    chatId: stableCoreNumericId(convKey),
    userId: stableCoreNumericId("user:u_owner"),
    kind: "archive",
    status: "awaiting_continue",
    sourceFiles: [],
    derivedFiles: [],
    summary: "Long answer fixture",
    extractedPath,
    createdAt: now,
    updatedAt: now,
  });

  const sentPayloads: Array<Record<string, unknown>> = [];
  const streamedCards: Array<{ messageId: string; card: object }> = [];
  let nextId = 1;
  const fakeChannel: CoreChannelLike = {
    send: vi.fn(async (_chatId, payload) => {
      sentPayloads.push(payload as Record<string, unknown>);
      return { messageId: `msg_${nextId++}` };
    }),
    stream: vi.fn<CoreChannelLike["stream"]>(async (_chatId, streamInput) => {
      const messageId = `msg_${nextId++}`;
      let current = streamInput.card.initial;
      streamedCards.push({ messageId, card: current });
      void streamInput.card.producer({
        messageId,
        get current() { return current; },
        update: async (next) => {
          current = typeof next === "function" ? next(current) : next;
          streamedCards.push({ messageId, card: current });
        },
      });
      return { messageId };
    }),
    updateCard: vi.fn(async (messageId, card) => {
      streamedCards.push({ messageId, card });
    }),
    downloadResource: vi.fn(async () => { throw new Error("Unexpected resource download"); }),
  };

  // Two distinct ~3200-char sections exceed the ~4920-char single-card budget -> 2 chunks (run card + 1 continuation card).
  const partOne = Array.from({ length: 40 }, (_, i) => `SECTION_ONE_LINE_${i}: ${"a".repeat(70)}`).join("\n");
  const partTwo = Array.from({ length: 40 }, (_, i) => `SECTION_TWO_LINE_${i}: ${"b".repeat(70)}`).join("\n");
  const longAnswer = `${partOne}\n\n${partTwo}`;

  const runtime = createCoreServiceRuntime();
  await handleCoreCardAction({
    channel: fakeChannel,
    runtime,
    stateDir,
    createRunCard: createCoreRunCardController,
    bridge: {
      handleAuthorizedMessage: async (input) => {
        await input.onEngineEvent?.({ type: "tool_use", toolName: "Read", toolInput: { file_path: "summary.txt" } });
        return { text: longAnswer };
      },
    },
    event: {
      messageId: "card_long_overflow",
      chatId: "chat_long_overflow",
      operator: { openId: "u_owner" },
      action: {
        value: {
          cctb_lark: "continue_archive",
          conversationKey: convKey,
          bridgeChatType: "private",
          uploadId,
        },
      },
    },
  });
  await until(async () => !runtime.chatQueue.isBusy(convKey));

  // Run card shows chunk 1 via stream/updateCard, and chunk 2+ spills to continuation cards via channel.send({ card }).
  const finalRunCardJson = JSON.stringify(streamedCards.at(-1));
  expect(finalRunCardJson).toContain("SECTION_ONE_LINE_0");
  expect(finalRunCardJson).not.toContain("SECTION_TWO_LINE_39");
  const continuationCards = sentPayloads.filter((p) => Boolean(p.card));
  expect(continuationCards.length).toBeGreaterThanOrEqual(1);
  expect(JSON.stringify(continuationCards)).toContain("SECTION_TWO_LINE_39");
  expect(sentPayloads.filter((p) => typeof p.text === "string" && p.text.includes("SECTION_ONE_LINE_0"))).toHaveLength(0);
  expect((await store.find(uploadId))?.status).toBe("completed");
});
