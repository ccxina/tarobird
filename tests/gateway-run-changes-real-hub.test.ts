import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { isRunActive, nativeRun } from "../src/client-protocol/run.js";
import { runChangeDetailSchema, runChangesSchema, runChangesSummarySchema } from "../src/client-protocol/run-changes.js";
import { unifiedPatchFromTexts } from "../src/core/recorded-diff.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { attachGateway } from "../src/gateway/service.js";
import { hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";

// The unit tests hand the Gateway a transport that already lists runs.changes.v1. Here a real Hub says what it
// supports, which is what decides whether a reply's card gets its counts at all.
let root: string, stateDir: string, hub: HubServer, gateway: GatewayChannel | undefined, secret: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "gateway-run-changes-")); stateDir = path.join(root, "instance"); await mkdir(stateDir);
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "en" }));
  hub = await HubServer.start({ stateDir: path.join(root, "hub") }); secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','Alpha',?)", [hashSecret(secret)]);
});
afterEach(async () => { await gateway?.disconnect(); gateway = undefined; await hub.close(); await rm(root, { recursive: true, force: true }); });

it("a reply through a real Hub and Gateway carries the counts of the edits its run recorded", async () => {
  gateway = await attachGateway({ stateDir, botId: "alpha", secret, engine: "codex", url: hub.instanceUrl.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge: {
    handleAuthorizedMessage: async input => {
      await input.onEngineEvent?.({ type: "tool_use", toolName: "Edit", toolUseId: "edit_1", toolInput: { file_path: "/work/notes.txt" } });
      await input.onEngineEvent?.({ type: "tool_result", toolName: "Edit", toolUseId: "edit_1", changes: [{ path: "/work/notes.txt", diff: "@@ -1,2 +1,3 @@\n one\n-two\n+2\n+three\n" }] });
      return { text: "Edited." };
    },
  } });
  const chat = await hub.store.createConversation("owner", ["alpha"], "Recorded changes", "create_changes");
  await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "ask", text: "Edit the notes", attachments: [] });
  const finished = async () => (await hub.store.snapshot("owner", chat.id)).messages.flatMap(message => message.authorType === "bot" ? message.blocks : [])
    .find(block => block.type === "card" && !!nativeRun(block) && !isRunActive(nativeRun(block)!.phase));
  const end = Date.now() + 10_000;
  while (!await finished()) { if (Date.now() > end) throw new Error("run_not_finished"); await new Promise(resolve => setTimeout(resolve, 20)); }
  const card = (await finished())!, run = card.type === "card" ? nativeRun(card)! : undefined;
  expect(run?.detailsUnavailable).toBeFalsy();
  expect(runChangesSummarySchema.parse(card.type === "card" ? card.extra?.runChanges : undefined)).toMatchObject({ runId: run!.id, revision: run!.revision, files: 1, edits: 1, additions: 2, deletions: 1 });
});

it("records Antigravity-style unified diffs identically in a non-Git directory and an isolated Git worktree while isolating attribution per conversation", async () => {
  // Set up BOTH an ordinary non-Git directory AND a linked Git worktree layout (external .git gitdir redirect file).
  const plainDir = path.join(root, "plain-workspace");
  await mkdir(plainDir, { recursive: true });
  const repoGitWorktreeDir = path.join(root, "git-repo", ".git", "worktrees", "isolated-379");
  const worktreeDir = path.join(root, "git-worktree");
  await mkdir(repoGitWorktreeDir, { recursive: true });
  await mkdir(worktreeDir, { recursive: true });
  await writeFile(path.join(worktreeDir, ".git"), `gitdir: ${repoGitWorktreeDir}\n`);
  await writeFile(path.join(worktreeDir, "feature.ts"), "export const version = 1;\nexport const mode = 'old';\n");

  // Unrelated dirty file already present in the isolated worktree (negative control).
  const unrelatedDiskFile = path.join(worktreeDir, "untracked-by-other-tool.txt");
  await writeFile(unrelatedDiskFile, "must never be attributed to any run\n");

  const worktreeFeature = path.join(worktreeDir, "feature.ts");
  const worktreeOtherConv = path.join(worktreeDir, "other-conversation.ts");
  const plainNotes = path.join(plainDir, "notes.md");

  let releaseActiveTurn!: () => void;
  const activeGate = new Promise<void>(resolve => { releaseActiveTurn = resolve; });

  gateway = await attachGateway({ stateDir, botId: "alpha", secret, engine: "antigravity", url: hub.instanceUrl.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge: {
    handleAuthorizedMessage: async input => {
      if (input.text === "edit-worktree-conv-a") {
        const before = "export const version = 1;\nexport const mode = 'old';\n";
        const after = "export const version = 2;\nexport const mode = 'new';\nexport const ready = true;\n";
        await writeFile(worktreeFeature, after);
        await input.onEngineEvent?.({ type: "tool_use", toolName: "edit_file", toolUseId: "ag_wt_1", toolInput: { Path: worktreeFeature } });
        await input.onEngineEvent?.({ type: "tool_result", toolName: "edit_file", toolUseId: "ag_wt_1", changes: [{ path: worktreeFeature, diff: unifiedPatchFromTexts(before, after)! }] });
        await activeGate;
        return { text: "Updated feature.ts in isolated worktree." };
      }
      if (input.text === "edit-worktree-conv-b") {
        const created = "export const convB = true;\n";
        await writeFile(worktreeOtherConv, created);
        await input.onEngineEvent?.({ type: "tool_use", toolName: "write_file", toolUseId: "ag_wt_2", toolInput: { Path: worktreeOtherConv } });
        await input.onEngineEvent?.({ type: "tool_result", toolName: "write_file", toolUseId: "ag_wt_2", changes: [{ path: worktreeOtherConv, diff: unifiedPatchFromTexts(undefined, created)! }] });
        return { text: "Created other-conversation.ts in the same worktree." };
      }
      if (input.text === "edit-plain-dir") {
        const created = "# Plain Dir\n\nNo git metadata here.\n";
        await writeFile(plainNotes, created);
        await input.onEngineEvent?.({ type: "tool_use", toolName: "write_file", toolUseId: "ag_plain_1", toolInput: { Path: plainNotes } });
        await input.onEngineEvent?.({ type: "tool_result", toolName: "write_file", toolUseId: "ag_plain_1", changes: [{ path: plainNotes, diff: unifiedPatchFromTexts(undefined, created)! }] });
        return { text: "Created notes.md in plain directory." };
      }
      // Read-only turn in the same dirty worktree.
      await input.onEngineEvent?.({ type: "tool_use", toolName: "read_file", toolUseId: "ag_ro_1", toolInput: { Path: worktreeFeature } });
      await input.onEngineEvent?.({ type: "tool_result", toolName: "read_file", toolUseId: "ag_ro_1", output: "ok" });
      return { text: "Read only." };
    },
  } });

  const waitForBotRun = async (conversationId: string, predicate: (active: boolean) => boolean) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const snap = await hub.store.snapshot("owner", conversationId);
      for (const message of snap.messages) {
        if (message.authorType !== "bot") continue;
        const card = message.blocks.find(b => b.type === "card" && !!nativeRun(b));
        if (card?.type === "card" && predicate(isRunActive(nativeRun(card)!.phase))) return { message, card, run: nativeRun(card)! };
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error(`timed_out_waiting_for_run:${conversationId}`);
  };

  const convA = await hub.store.createConversation("owner", ["alpha"], "Worktree A", "wt_conv_a");
  await hub.store.sendMessage("owner", { conversationId: convA.id, clientMsgId: "m_wt_a", text: "edit-worktree-conv-a", attachments: [] });

  // While active: extra.runChanges is withheld and HubRunChanges reports state="active" (not "not_recorded").
  const activeA = await waitForBotRun(convA.id, active => active);
  expect(activeA.card.extra?.runChanges).toBeUndefined();
  const activeEvidence = runChangesSchema.parse(await hub.runChanges.read("owner", activeA.message.id, { conversationId: convA.id, botId: "alpha", runId: activeA.run.id }, new AbortController().signal, async () => {}));
  expect(activeEvidence.state).toBe("active");

  releaseActiveTurn();
  const doneA = await waitForBotRun(convA.id, active => !active);
  const summaryA = runChangesSummarySchema.parse(doneA.card.extra?.runChanges);
  expect(summaryA).toMatchObject({ runId: doneA.run.id, revision: doneA.run.revision, files: 1, edits: 1, additions: 3, deletions: 2, unavailable: 0, childEdits: 0 });
  const listA = runChangesSchema.parse(await hub.runChanges.read("owner", doneA.message.id, { conversationId: convA.id, botId: "alpha", runId: doneA.run.id }, new AbortController().signal, async () => {}));
  expect(listA.state).toBe("recorded");
  expect(listA.items.map(i => i.path)).toEqual([worktreeFeature]);

  // Negative control: Conversation B edits a different file in the SAME isolated Git worktree.
  const convB = await hub.store.createConversation("owner", ["alpha"], "Worktree B", "wt_conv_b");
  await hub.store.sendMessage("owner", { conversationId: convB.id, clientMsgId: "m_wt_b", text: "edit-worktree-conv-b", attachments: [] });
  const doneB = await waitForBotRun(convB.id, active => !active);
  const listB = runChangesSchema.parse(await hub.runChanges.read("owner", doneB.message.id, { conversationId: convB.id, botId: "alpha", runId: doneB.run.id }, new AbortController().signal, async () => {}));
  expect(listB.items.map(i => i.path)).toEqual([worktreeOtherConv]);
  // Re-read Conv A after Conv B's edit in the same worktree: zero cross-conversation leakage.
  const listAAfterB = runChangesSchema.parse(await hub.runChanges.read("owner", doneA.message.id, { conversationId: convA.id, botId: "alpha", runId: doneA.run.id }, new AbortController().signal, async () => {}));
  expect(listAAfterB.items.map(i => i.path)).toEqual([worktreeFeature]);

  // Ordinary non-Git directory works identically.
  const convPlain = await hub.store.createConversation("owner", ["alpha"], "Plain Dir", "plain_conv");
  await hub.store.sendMessage("owner", { conversationId: convPlain.id, clientMsgId: "m_plain", text: "edit-plain-dir", attachments: [] });
  const donePlain = await waitForBotRun(convPlain.id, active => !active);
  expect(runChangesSummarySchema.parse(donePlain.card.extra?.runChanges)).toMatchObject({ files: 1, edits: 1, additions: 3, deletions: 0, unavailable: 0 });
  const listPlain = runChangesSchema.parse(await hub.runChanges.read("owner", donePlain.message.id, { conversationId: convPlain.id, botId: "alpha", runId: donePlain.run.id }, new AbortController().signal, async () => {}));
  expect(listPlain.items.map(i => i.path)).toEqual([plainNotes]);

  // Completed read-only turn in the same dirty worktree produces 0 changes (no false positive).
  const convRo = await hub.store.createConversation("owner", ["alpha"], "Read Only", "ro_conv");
  await hub.store.sendMessage("owner", { conversationId: convRo.id, clientMsgId: "m_ro", text: "read-only", attachments: [] });
  const doneRo = await waitForBotRun(convRo.id, active => !active);
  expect(runChangesSummarySchema.parse(doneRo.card.extra?.runChanges)).toMatchObject({ files: 0, edits: 0, additions: 0, deletions: 0, unavailable: 0, childEdits: 0 });
  const listRo = runChangesSchema.parse(await hub.runChanges.read("owner", doneRo.message.id, { conversationId: convRo.id, botId: "alpha", runId: doneRo.run.id }, new AbortController().signal, async () => {}));
  expect(listRo.state).toBe("not_recorded");
  expect(listRo.items).toEqual([]);
});

it("marks dense rewrites and beyond-Myers edits with unchanged interiors as unavailable/partial without miscounting unchanged lines", async () => {
  const worktreeDir = path.join(root, "git-worktree-dense");
  await mkdir(worktreeDir, { recursive: true });
  const tablePath = path.join(worktreeDir, "dense-table.txt");
  const interiorPath = path.join(worktreeDir, "interior-unchanged.txt");
  const denseOld = Array.from({ length: 90_000 }, (_, i) => `a${i % 10}`).join("\n") + "\n";
  const denseNew = Array.from({ length: 90_000 }, (_, i) => `b${i % 10}`).join("\n") + "\n";
  const keepMid = Array.from({ length: 600 }, (_, i) => `keep_${i}`);
  const interiorOld = ["first_old", ...keepMid, ...Array.from({ length: 520 }, (_, i) => `end_old_${i}`)].join("\n") + "\n";
  const interiorNew = ["first_new", ...keepMid, ...Array.from({ length: 520 }, (_, i) => `end_new_${i}`)].join("\n") + "\n";

  gateway = await attachGateway({ stateDir, botId: "alpha", secret, engine: "antigravity", url: hub.instanceUrl.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge: {
    handleAuthorizedMessage: async input => {
      if (input.text === "interior") {
        await writeFile(interiorPath, interiorNew);
        await input.onEngineEvent?.({ type: "tool_use", toolName: "edit_file", toolUseId: "ag_int_1", toolInput: { Path: interiorPath } });
        await input.onEngineEvent?.({ type: "tool_result", toolName: "edit_file", toolUseId: "ag_int_1", changes: [{ path: interiorPath, diff: unifiedPatchFromTexts(interiorOld, interiorNew)! }] });
        return { text: "Updated interior-unchanged.txt." };
      }
      await writeFile(tablePath, denseNew);
      await input.onEngineEvent?.({ type: "tool_use", toolName: "edit_file", toolUseId: "ag_dense_1", toolInput: { Path: tablePath } });
      await input.onEngineEvent?.({ type: "tool_result", toolName: "edit_file", toolUseId: "ag_dense_1", changes: [{ path: tablePath, diff: unifiedPatchFromTexts(denseOld, denseNew)! }] });
      return { text: "Rewrote dense-table.txt." };
    },
  } });

  const waitDone = async (conversationId: string) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const snap = await hub.store.snapshot("owner", conversationId);
      for (const message of snap.messages) {
        if (message.authorType !== "bot") continue;
        const card = message.blocks.find(b => b.type === "card" && !!nativeRun(b) && !isRunActive(nativeRun(b)!.phase));
        if (card?.type === "card") return { messageId: message.id, card, run: nativeRun(card)! };
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error("timed_out");
  };

  for (const [title, key, prompt, expectedPath] of [
    ["Dense Rewrite", "dense_conv", "rewrite", tablePath],
    ["Beyond Myers With Unchanged Interior", "interior_conv", "interior", interiorPath],
  ] as const) {
    const chat = await hub.store.createConversation("owner", ["alpha"], title, key);
    await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: `m_${key}`, text: prompt, attachments: [] });
    const done = await waitDone(chat.id);
    const summary = runChangesSummarySchema.parse(done.card.extra?.runChanges);
    expect(summary).toMatchObject({ runId: done.run.id, revision: done.run.revision, files: 1, edits: 1, additions: null, deletions: null, unavailable: 1, partial: true });
    const list = runChangesSchema.parse(await hub.runChanges.read("owner", done.messageId, { conversationId: chat.id, botId: "alpha", runId: done.run.id }, new AbortController().signal, async () => {}));
    expect(list).toMatchObject({ state: "recorded", partial: true, unavailable: 1 });
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ path: expectedPath, additions: null, deletions: null, partial: true });
    const detail = runChangeDetailSchema.parse(await hub.runChanges.read("owner", done.messageId, { conversationId: chat.id, botId: "alpha", runId: done.run.id, key: list.items[0]!.key, revision: list.revision }, new AbortController().signal, async () => {}));
    expect(detail.reason).toBe("unavailable");
    expect(detail.hunks).toEqual([]);
  }
});

it("records a single-line edit at the end of a >4 MiB file accurately and marks >4 MiB full rewrites unavailable", async () => {
  const worktreeDir = path.join(root, "git-worktree-large");
  await mkdir(worktreeDir, { recursive: true });
  const tailPath = path.join(worktreeDir, "large-tail.txt");
  const fullPath = path.join(worktreeDir, "large-full.txt");
  const baseLine = "unchanged_row_0123456789_abcdef_01234567\n";
  const prefix = baseLine.repeat(54_999);
  const tailOld = prefix + "old_tail_line\n";
  const tailNew = prefix + "new_tail_line\n";
  const fullOld = ("0123456789abcdef\n").repeat(140_000);
  const fullNew = ("fedcba9876543210\n").repeat(140_000);

  gateway = await attachGateway({ stateDir, botId: "alpha", secret, engine: "antigravity", url: hub.instanceUrl.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge: {
    handleAuthorizedMessage: async input => {
      if (input.text === "tail-edit") {
        await input.onEngineEvent?.({ type: "tool_use", toolName: "edit_file", toolUseId: "ag_tail", toolInput: { Path: tailPath } });
        await input.onEngineEvent?.({ type: "tool_result", toolName: "edit_file", toolUseId: "ag_tail", changes: [{ path: tailPath, diff: unifiedPatchFromTexts(tailOld, tailNew)! }] });
        return { text: "Edited tail." };
      }
      await input.onEngineEvent?.({ type: "tool_use", toolName: "edit_file", toolUseId: "ag_full", toolInput: { Path: fullPath } });
      await input.onEngineEvent?.({ type: "tool_result", toolName: "edit_file", toolUseId: "ag_full", changes: [{ path: fullPath, diff: unifiedPatchFromTexts(fullOld, fullNew)! }] });
      return { text: "Rewrote large file." };
    },
  } });

  const waitDone = async (conversationId: string) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const snap = await hub.store.snapshot("owner", conversationId);
      for (const message of snap.messages) {
        if (message.authorType !== "bot") continue;
        const card = message.blocks.find(b => b.type === "card" && !!nativeRun(b) && !isRunActive(nativeRun(b)!.phase));
        if (card?.type === "card") return { messageId: message.id, card, run: nativeRun(card)! };
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error("timed_out");
  };

  // Single-line tail edit in >4 MiB file reports exact +1 -1 at line 55,000, not hundreds of prefix deletions.
  const chatTail = await hub.store.createConversation("owner", ["alpha"], "Large Tail", "large_tail_conv");
  await hub.store.sendMessage("owner", { conversationId: chatTail.id, clientMsgId: "m_tail", text: "tail-edit", attachments: [] });
  const doneTail = await waitDone(chatTail.id);
  expect(runChangesSummarySchema.parse(doneTail.card.extra?.runChanges)).toMatchObject({ files: 1, edits: 1, additions: 1, deletions: 1, unavailable: 0, partial: false });
  const listTail = runChangesSchema.parse(await hub.runChanges.read("owner", doneTail.messageId, { conversationId: chatTail.id, botId: "alpha", runId: doneTail.run.id }, new AbortController().signal, async () => {}));
  expect(listTail.items[0]).toMatchObject({ path: tailPath, additions: 1, deletions: 1, partial: false });
  const detailTail = runChangeDetailSchema.parse(await hub.runChanges.read("owner", doneTail.messageId, { conversationId: chatTail.id, botId: "alpha", runId: doneTail.run.id, key: listTail.items[0]!.key, revision: listTail.revision }, new AbortController().signal, async () => {}));
  expect(detailTail.hunks[0]!.lines.find(l => l.kind === "add")).toMatchObject({ newLine: 55_000, text: "new_tail_line" });

  // Full >4 MiB body rewrite keeps the path and marks counts/content unavailable instead of fabricating deletions.
  const chatFull = await hub.store.createConversation("owner", ["alpha"], "Large Full", "large_full_conv");
  await hub.store.sendMessage("owner", { conversationId: chatFull.id, clientMsgId: "m_full", text: "full-rewrite", attachments: [] });
  const doneFull = await waitDone(chatFull.id);
  expect(runChangesSummarySchema.parse(doneFull.card.extra?.runChanges)).toMatchObject({ files: 1, edits: 1, additions: null, deletions: null, unavailable: 1, partial: true });
  const listFull = runChangesSchema.parse(await hub.runChanges.read("owner", doneFull.messageId, { conversationId: chatFull.id, botId: "alpha", runId: doneFull.run.id }, new AbortController().signal, async () => {}));
  expect(listFull).toMatchObject({ state: "recorded", partial: true, unavailable: 1 });
  expect(listFull.items[0]).toMatchObject({ path: fullPath, additions: null, deletions: null, partial: true });
  const detailFull = runChangeDetailSchema.parse(await hub.runChanges.read("owner", doneFull.messageId, { conversationId: chatFull.id, botId: "alpha", runId: doneFull.run.id, key: listFull.items[0]!.key, revision: listFull.revision }, new AbortController().signal, async () => {}));
  expect(detailFull.reason).toBe("unavailable");
});
