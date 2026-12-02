import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { parseRecordedPatch, RECORDED_DIFF_MAX_CHARS, recordedEdits, summarizeRecordedChanges, unifiedPatchFromTexts, wholeFilePatch } from "../src/core/recorded-diff.js";
import { HubRunChanges } from "../src/hub/run-changes.js";
import { HubStore } from "../src/hub/store.js";
import { RunJournal } from "../src/hub/run-journal.js";
import { createRunRecord, recordRunEvent, summarizeRun } from "../src/core/run-record.js";
import { runChangesSchema, runChangeDetailSchema } from "../src/client-protocol/run-changes.js";
import { RUN_RETENTION_MS, type RunEntry } from "../src/client-protocol/run.js";

const patch = "@@ -1,2 +1,3 @@\n const keep = 1;\n-old();\n+newCall();\n+done();";
const edit = (seq = 1, other: Partial<RunEntry> = {}): RunEntry => ({ seq, revision: 1, kind: "tool", status: "done", name: "Edit", at: 10,
  changes: [{ path: "/project/app.ts", diff: patch }], ...other });
describe("recorded patch evidence", () => {
  it("preserves actual coordinates and counts, and treats raw text honestly", () => {
    expect(parseRecordedPatch(patch)).toMatchObject({ format: "unified", additions: 2, deletions: 1, partial: false });
    expect(parseRecordedPatch(patch).hunks[0]!.lines[2]).toMatchObject({ text: "newCall();", newLine: 2, oldLine: null });
    expect(parseRecordedPatch("plain file")).toMatchObject({ format: "raw", additions: null, deletions: null });
    expect(parseRecordedPatch("- \n+ new")).toMatchObject({ format: "signed", additions: null, deletions: null });
    expect(parseRecordedPatch("-old\n+new").hunks[0]!.lines.every(line => line.oldLine === null && line.newLine === null)).toBe(true);
    expect(parseRecordedPatch("").format).toBe("empty"); expect(parseRecordedPatch("GIT binary patch").format).toBe("binary");
  });
  it("does not invent positions from malformed, clipped or overlapping hunks", () => {
    for (const value of ["@@ -1,2 +1,2 @@\n-old\n+new", patch + "\n@@ -1 +1 @@\n-x\n+y", "-unpositioned\n+missing\n" + patch]) {
      const result = parseRecordedPatch(value); expect(result.partial).toBe(true);
      expect(result.hunks.flatMap(h => h.lines).every(line => line.oldLine === null && line.newLine === null)).toBe(true);
    }
  });
  it("bounds rows and preserves complete captured counts for large patches", () => {
    const result = parseRecordedPatch(wholeFilePatch("x\n".repeat(3000), "add"), 200);
    expect(result.additions).toBe(3000); expect(result.rows).toBe(3001);
    expect(result.hunks.flatMap(h => h.lines)).toHaveLength(199);
    expect(parseRecordedPatch(wholeFilePatch("a\nb", "delete"))).toMatchObject({ additions: 0, deletions: 2, partial: false });
    expect(parseRecordedPatch(wholeFilePatch("", "add"))).toMatchObject({ additions: 0, deletions: 0, partial: false });
  });
  it("counts receipts once, excludes failed/child work, and marks missing evidence", () => {
    const result = summarizeRecordedChanges([edit(), edit(2), edit(3, { status: "error" }), edit(4, { scope: { id: "child", kind: "subagent" } }), edit(5, { changes: undefined })]);
    expect(result).toMatchObject({ files: 1, edits: 2, additions: 4, deletions: 2, unavailable: 2, childEdits: 1 });
    expect(summarizeRecordedChanges([edit(1, { changes: [{ path: "app.ts", diff: patch }] }), edit(2, { changes: [{ path: "app.ts", diff: patch }] })]).files).toBe(2);
    expect(summarizeRecordedChanges([edit(1, { changes: [{ path: "/project/.env", diff: patch }] })]).additions).toBeNull();
  });
  it("recognizes the shared capture budget boundary and empty later patches", () => {
    const data = recordedEdits([edit(1, { truncated: true, changes: [{ path: "/one", diff: "x".repeat(32768) }, { path: "/two", diff: "" }] })]);
    expect(data.partial).toBe(true); expect(data.edits.every(value => value.partial)).toBe(true);
    expect(data.edits[1]!.stats.additions).toBeNull();
  });
  it("builds compact unified hunks from full before/after file texts", () => {
    expect(unifiedPatchFromTexts("same\n", "same\n")).toBeUndefined();
    const added = unifiedPatchFromTexts(undefined, "first\nsecond\n");
    expect(added).toBe("@@ -0,0 +1,2 @@\n+first\n+second");
    expect(parseRecordedPatch(added!)).toMatchObject({ format: "unified", additions: 2, deletions: 0, partial: false });
    expect(parseRecordedPatch(unifiedPatchFromTexts(null, "")!)).toMatchObject({ format: "unified", additions: 0, deletions: 0, partial: false });
    expect(parseRecordedPatch(unifiedPatchFromTexts("gone\n", "")!)).toMatchObject({ format: "unified", additions: 0, deletions: 1, partial: false });
    expect(parseRecordedPatch(unifiedPatchFromTexts("a", "a\0b")!)).toMatchObject({ format: "binary" });

    // Editing one line inside a 400-line file stays compact with exact unified line numbers.
    const lines = Array.from({ length: 400 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
    const before = lines.join("\n") + "\n";
    const updated = [...lines];
    updated[200] = "export const line_201 = 999;";
    updated.splice(201, 0, "export const added_202 = true;");
    const compact = unifiedPatchFromTexts(before, updated.join("\n") + "\n")!;
    expect(compact.length).toBeLessThan(600);
    const parsedCompact = parseRecordedPatch(compact);
    expect(parsedCompact).toMatchObject({ format: "unified", additions: 2, deletions: 1, partial: false });
    expect(parsedCompact.hunks).toHaveLength(1);
    expect(parsedCompact.hunks[0]!.lines.find(l => l.kind === "delete")).toMatchObject({ oldLine: 201, newLine: null, text: "export const line_201 = 201;" });
    expect(parsedCompact.hunks[0]!.lines.find(l => l.text === "export const added_202 = true;")).toMatchObject({ oldLine: null, newLine: 202 });

    // Multi-hunk edit preserves both hunks and accurate line numbers.
    const multi = [...lines];
    multi[2] = "export const line_3 = 30;";
    multi[380] = "export const line_381 = 3810;";
    const parsedMulti = parseRecordedPatch(unifiedPatchFromTexts(before, multi.join("\n") + "\n")!);
    expect(parsedMulti).toMatchObject({ format: "unified", additions: 2, deletions: 2, partial: false });
    expect(parsedMulti.hunks).toHaveLength(2);
    expect(parsedMulti.hunks[0]!.lines.find(l => l.kind === "add")).toMatchObject({ newLine: 3 });
    expect(parsedMulti.hunks[1]!.lines.find(l => l.kind === "add")).toMatchObject({ newLine: 381 });

    // Trailing-newline change and CRLF normalization remain valid unified patches.
    const eofChange = parseRecordedPatch(unifiedPatchFromTexts("alpha\nbeta", "alpha\nbeta\n")!);
    expect(eofChange).toMatchObject({ format: "unified", additions: 1, deletions: 1, partial: false });
    const crlf = parseRecordedPatch(unifiedPatchFromTexts("one\r\ntwo\r\n", "one\r\nTWO\r\n")!);
    expect(crlf).toMatchObject({ format: "unified", additions: 1, deletions: 1, partial: false });

    // Changes beyond the Myers distance bound return "" (preserving path with unavailable/partial
    // evidence) instead of mislabeling unchanged interior lines as deletions/additions.
    const unchangedMiddle = Array.from({ length: 600 }, (_, i) => `keep_${i}`);
    const beyondOld = ["head_old", ...unchangedMiddle, ...Array.from({ length: 520 }, (_, i) => `tail_old_${i}`)].join("\n") + "\n";
    const beyondNew = ["head_new", ...unchangedMiddle, ...Array.from({ length: 520 }, (_, i) => `tail_new_${i}`)].join("\n") + "\n";
    expect(beyondOld.length + beyondNew.length).toBeLessThan(RECORDED_DIFF_MAX_CHARS);
    expect(unifiedPatchFromTexts(beyondOld, beyondNew)).toBe("");

    // Dense 90,000-line (~180 KB+) rewrite also exceeds Myers without throwing RangeError and
    // returns "" so recordedEdits keeps the path with unavailable/partial evidence.
    const denseOld = Array.from({ length: 90_000 }, (_, i) => `a${i % 10}`).join("\n") + "\n";
    const denseNew = Array.from({ length: 90_000 }, (_, i) => `b${i % 10}`).join("\n") + "\n";
    expect(unifiedPatchFromTexts(denseOld, denseNew)).toBe("");

    // Pure insertion exceeding 32 KiB streams a bounded partial unified patch (all lines genuinely added).
    const pureInsertOld = "anchor_top\nanchor_bottom\n";
    const pureInsertNew = "anchor_top\n" + Array.from({ length: 9_000 }, (_, i) => `added_row_${i}`).join("\n") + "\nanchor_bottom\n";
    const pureInsertPatch = unifiedPatchFromTexts(pureInsertOld, pureInsertNew)!;
    expect(pureInsertPatch.length).toBeLessThanOrEqual(RECORDED_DIFF_MAX_CHARS);
    expect(pureInsertPatch.startsWith("@@ -1,2 +1,9002 @@\n")).toBe(true);
    const pureInsertParsed = parseRecordedPatch(pureInsertPatch, 200);
    expect(pureInsertParsed).toMatchObject({ format: "unified", partial: true });
    expect(pureInsertParsed.hunks.flatMap(h => h.lines).every(l => l.oldLine === null && l.newLine === null)).toBe(true);

    // Sparse edits at opposite ends of a 90,000-line file stay compact and complete via O(d) backtracking.
    const sparseBase = Array.from({ length: 90_000 }, (_, i) => `row_${i + 1}`);
    const sparseOld = sparseBase.join("\n") + "\n";
    sparseBase[0] = "row_1_changed";
    sparseBase[89_999] = "row_90000_changed";
    const sparsePatch = unifiedPatchFromTexts(sparseOld, sparseBase.join("\n") + "\n")!;
    expect(sparsePatch.length).toBeLessThan(600);
    const sparseParsed = parseRecordedPatch(sparsePatch);
    expect(sparseParsed).toMatchObject({ format: "unified", additions: 2, deletions: 2, partial: false });
    expect(sparseParsed.hunks).toHaveLength(2);
    expect(sparseParsed.hunks[0]!.lines.find(l => l.kind === "add")).toMatchObject({ newLine: 1 });
    expect(sparseParsed.hunks[1]!.lines.find(l => l.kind === "add")).toMatchObject({ newLine: 90_000 });

    // Bounded whole-file creation and hunk-boundary truncation always surface partial=true.
    const boundedNew = unifiedPatchFromTexts(undefined, denseNew)!;
    expect(boundedNew.length).toBeLessThanOrEqual(RECORDED_DIFF_MAX_CHARS);
    expect(parseRecordedPatch(boundedNew, 200)).toMatchObject({ format: "unified", partial: true });

    const twoHunkOld = Array.from({ length: 30 }, (_, i) => `line_${i + 1}_payload`).join("\n") + "\n";
    const twoHunkArr = Array.from({ length: 30 }, (_, i) => `line_${i + 1}_payload`);
    twoHunkArr[0] = "line_1_changed";
    twoHunkArr[25] = "line_26_changed";
    const hunk1Only = unifiedPatchFromTexts(twoHunkOld, twoHunkArr.join("\n") + "\n", 130)!;
    expect(hunk1Only.length).toBeLessThanOrEqual(130);
    expect(parseRecordedPatch(hunk1Only)).toMatchObject({ format: "unified", partial: true });

    // Tiny budget that cannot fit even a hunk header returns "" so recordedEdits flags unavailable/partial.
    expect(unifiedPatchFromTexts("a\n", "b\n", 5)).toBe("");
    expect(summarizeRecordedChanges([edit(1, { changes: [{ path: "/wt/huge.txt", diff: "" }] })])).toMatchObject({
      files: 1, edits: 1, additions: null, deletions: null, unavailable: 1, partial: true,
    });

    // Multi-megabyte (>4 MiB) localized single-line edits trim unchanged prefix/suffix in O(N)
    // and report the exact changed hunk without mislabeling unchanged lines as deletions.
    const largeLine = "unchanged_payload_0123456789_abcdef_0123\n"; // 41 chars -> 55k lines ~= 2.25 MiB each (>4.5 MiB combined)
    const largePrefix = largeLine.repeat(54_999);
    const largeLastOld = largePrefix + "tail_before_value\n";
    const largeLastNew = largePrefix + "tail_after_value\n";
    expect(largeLastOld.length + largeLastNew.length).toBeGreaterThan(4 * 1024 * 1024);
    const largeLastPatch = unifiedPatchFromTexts(largeLastOld, largeLastNew)!;
    const largeLastParsed = parseRecordedPatch(largeLastPatch);
    expect(largeLastParsed).toMatchObject({ format: "unified", additions: 1, deletions: 1, partial: false });
    expect(largeLastParsed.hunks).toHaveLength(1);
    expect(largeLastParsed.hunks[0]!.header).toBe("@@ -54997,4 +54997,4 @@");
    expect(largeLastParsed.hunks[0]!.lines.find(l => l.kind === "delete")).toMatchObject({ oldLine: 55_000, text: "tail_before_value" });
    expect(largeLastParsed.hunks[0]!.lines.find(l => l.kind === "add")).toMatchObject({ newLine: 55_000, text: "tail_after_value" });

    const largeMidBefore = largeLine.repeat(24_999) + "mid_before\n" + largeLine.repeat(30_000);
    const largeMidAfter = largeLine.repeat(24_999) + "mid_after\n" + largeLine.repeat(30_000);
    const largeMidParsed = parseRecordedPatch(unifiedPatchFromTexts(largeMidBefore, largeMidAfter)!);
    expect(largeMidParsed).toMatchObject({ format: "unified", additions: 1, deletions: 1, partial: false });
    expect(largeMidParsed.hunks[0]!.lines.find(l => l.kind === "add")).toMatchObject({ newLine: 25_000, text: "mid_after" });

    // Multi-megabyte (>4 MiB) full-body rewrite returns "" so recordedEdits keeps the path
    // and marks content/counts unavailable instead of fabricating prefix deletions.
    const hugeOld = ("0123456789abcdef\n").repeat(140_000);
    const hugeNew = ("fedcba9876543210\n").repeat(140_000);
    expect(unifiedPatchFromTexts(hugeOld, hugeNew)).toBe("");
    expect(summarizeRecordedChanges([edit(1, { changes: [{ path: "/wt/huge-rewrite.txt", diff: "" }] })])).toMatchObject({
      files: 1, edits: 1, additions: null, deletions: null, unavailable: 1, partial: true,
    });

    // Exact 32,768-char boundary where ONLY "\ No newline at end of file" would overflow:
    // never report partial=false with an invented line number; treat line+marker atomically.
    const singleHeader = "@@ -0,0 +1,1 @@";
    const exactOverflowLine = "x".repeat(RECORDED_DIFF_MAX_CHARS - singleHeader.length - 2); // header + "\n+" + line === 32,768
    expect(singleHeader.length + 2 + exactOverflowLine.length).toBe(RECORDED_DIFF_MAX_CHARS);
    expect(unifiedPatchFromTexts(undefined, exactOverflowLine)).toBe("");

    // When the line plus "\ No newline at end of file" fits at exactly 32,768 chars, it remains complete.
    const exactFitLine = "x".repeat(RECORDED_DIFF_MAX_CHARS - singleHeader.length - 2 - 1 - "\\ No newline at end of file".length);
    const exactFitPatch = unifiedPatchFromTexts(undefined, exactFitLine)!;
    expect(exactFitPatch.length).toBe(RECORDED_DIFF_MAX_CHARS);
    expect(parseRecordedPatch(exactFitPatch)).toMatchObject({ format: "unified", additions: 1, deletions: 0, partial: false });

    // Two-line file without trailing newline where line 1 fits and line 2 + marker overflows yields partial=true.
    const twoLineNoNl = "first_line\n" + "y".repeat(RECORDED_DIFF_MAX_CHARS - 30);
    const twoLinePatch = unifiedPatchFromTexts(undefined, twoLineNoNl)!;
    expect(twoLinePatch.length).toBeLessThanOrEqual(RECORDED_DIFF_MAX_CHARS);
    const twoLineParsed = parseRecordedPatch(twoLinePatch);
    expect(twoLineParsed).toMatchObject({ format: "unified", partial: true });
    expect(twoLineParsed.hunks.flatMap(h => h.lines).every(l => l.oldLine === null && l.newLine === null)).toBe(true);
  });
  it("flags Antigravity edit tools lacking recorded changes as unavailable", () => {
    const missing = summarizeRecordedChanges([
      edit(1, { name: "write_to_file", changes: undefined }),
      edit(2, { name: "replace_file_content", changes: undefined }),
      edit(3, { name: "multi_replace_file_content", changes: undefined }),
      edit(4, { name: "read_file", changes: undefined }),
    ]);
    expect(missing).toMatchObject({ files: 0, edits: 0, unavailable: 3, childEdits: 0 });
  });
});

describe("historical run changes use stored evidence only", () => {
  let root: string, store: HubStore, reader: HubRunChanges, chat: string, record: ReturnType<typeof createRunRecord>;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "recorded-diff-")); store = await HubStore.open(root); reader = new HubRunChanges(store);
    await store.db.run("INSERT INTO users VALUES('other','Other','member')");
    await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','Bot','fixture')");
    chat = (await store.createConversation("owner", ["bot"], "Recorded changes", "create")).id;
    record = createRunRecord();
    for (let seq = 0; seq < 2; seq++) {
      recordRunEvent(record, { type: "tool_use", toolName: "Edit", toolUseId: `edit-${seq}` });
      recordRunEvent(record, { type: "tool_result", toolUseId: `edit-${seq}`, changes: [{ path: path.join(root, "project.ts"), diff: patch.replace("newCall", `change${seq}`) }] });
    }
    await new RunJournal(store).write("bot", { conversationId: chat, messageId: "msg", runId: record.id, entries: record.entries });
    await publish();
  });
  afterEach(async () => { await store.db.close(); await rm(root, { recursive: true, force: true }); });
  async function publish(status = "done", extra = {}) {
    await store.publishBotMessage("bot", { id: "msg", conversationId: chat, blocks: [{ type: "card", elements: [], extra: { nativeRun: { ...JSON.parse(JSON.stringify(summarizeRun(record, status))), ...extra } } }], status: status === "running" ? "streaming" : "complete" });
  }
  const read = (query = {}, user = "owner") => reader.read(user, "msg", { conversationId: chat, botId: "bot", ...query }, new AbortController().signal, async () => {});
  it("works without a Git repo, lists no patch bodies, and stays historical after file changes/deletion", async () => {
    const list = runChangesSchema.parse(await read()); expect(list.items).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain("change0");
    expect(list.items[0]).toMatchObject({ additions: 4, deletions: 2, edits: 2 });
    const query = { key: list.items[0]!.key, revision: list.revision };
    const first = runChangeDetailSchema.parse(await read(query));
    expect(first.operations).toHaveLength(2); expect(JSON.stringify(first.hunks)).toContain("change0");
    await writeFile(path.join(root, "project.ts"), "unrelated later content");
    expect(await read(query)).toEqual(first);
    await rm(path.join(root, "project.ts")); expect(await read(query)).toEqual(first);
    expect(JSON.stringify((await read({ ...query, operation: first.operations[1]!.id })))).toContain("change1");
  });
  it("rejects wrong conversation, wrong bot, nonmember and per-user deletion", async () => {
    await expect(read({ conversationId: "elsewhere" })).rejects.toMatchObject({ code: "run_changes_forbidden" });
    await expect(read({ botId: "foreign" })).rejects.toMatchObject({ code: "run_changes_forbidden" });
    await expect(read({}, "other")).rejects.toMatchObject({ code: "conversation_forbidden" });
    await store.db.run("INSERT INTO message_deletions(user_id,message_id,deleted_at) VALUES(?,?,?)", ["owner", "msg", Date.now()]);
    await expect(read()).rejects.toMatchObject({ code: "message_not_found" });
  });
  it("retains historical visibility if the bot is later removed, without reading its workspace", async () => {
    await store.db.run("DELETE FROM conversation_members WHERE conversation_id=? AND member_type='bot'", [chat]);
    expect(runChangesSchema.parse(await read()).items).toHaveLength(1);
  });
  it("requires refreshed metadata when evidence or details-availability changes", async () => {
    const list = runChangesSchema.parse(await read());
    await publish("done", { detailsUnavailable: true });
    await expect(read({ key: list.items[0]!.key, revision: list.revision })).rejects.toMatchObject({ code: "run_changes_changed" });
    expect(runChangesSchema.parse(await read()).partial).toBe(true);
  });
  it("distinguishes active, expired, missing and interrupted evidence", async () => {
    await publish("running"); expect(runChangesSchema.parse(await read()).state).toBe("active");
    await publish("done", { phase: "interrupted" }); expect(runChangesSchema.parse(await read()).partial).toBe(true);
    await publish("done", { endedAt: Date.now() - RUN_RETENTION_MS - 1 });
    expect(runChangesSchema.parse(await read())).toMatchObject({ state: "expired", partial: true, items: [] });
    await publish(); await store.db.run("DELETE FROM run_journal");
    expect(runChangesSchema.parse(await read()).state).toBe("not_recorded");
  });
  it("cancels promptly but retains admission until the queued operation settles", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const abort = new AbortController();
    const first = reader.read("owner", "msg", { conversationId: chat, botId: "bot" }, abort.signal, () => gate);
    const second = reader.read("owner", "msg", { conversationId: chat, botId: "bot" }, new AbortController().signal, () => gate);
    abort.abort(); await expect(first).rejects.toMatchObject({ code: "request_aborted" });
    await expect(read()).rejects.toMatchObject({ code: "run_changes_busy" });
    release(); await second;
    expect(runChangesSchema.parse(await read()).state).toBe("recorded");
  });
});
