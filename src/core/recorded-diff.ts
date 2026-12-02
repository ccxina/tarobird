import type { RunEntry } from "../client-protocol/run.js";
import type { WorkspaceDiffHunk, WorkspaceDiffLine } from "../client-protocol/workspace-diff.js";
import { isCredentialStylePath } from "../runtime/credential-files.js";

const utf8 = new TextEncoder();
export const generatedChange = (file: string) => /(?:^|[\\/])(?:node_modules|dist|build|coverage|vendor)[\\/]/i.test(file) || /(?:^|[\\/])(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|Gemfile\.lock|poetry\.lock|uv\.lock)$|\.(?:min\.(?:js|css)|map|generated\.[^/]+)$/i.test(file);
/** Native add/delete receipts contain the complete side, not a unified patch. */
export function wholeFilePatch(text: string, side: "add" | "delete"): string {
  const lines = text ? text.replace(/\r\n/g, "\n").split("\n") : [];
  if (text.endsWith("\n")) lines.pop();
  const header = side === "add" ? `@@ -0,0 +${lines.length ? 1 : 0},${lines.length} @@` : `@@ -${lines.length ? 1 : 0},${lines.length} +0,0 @@`;
  return [header, ...lines.map(line => (side === "add" ? "+" : "-") + line), ...(text && !text.endsWith("\n") ? ["\\ No newline at end of file"] : [])].join("\n");
}
type PatchOp = { kind: "context" | "delete" | "add"; oldIdx?: number; newIdx?: number; text: string };
const MYERS_MAX_D = 1024;
const UNIFIED_CONTEXT = 3;
function splitPatchLines(text: string): { lines: string[]; trailingNewline: boolean } {
  if (!text) return { lines: [], trailingNewline: true };
  const normalized = text.replace(/\r\n/g, "\n");
  const trailingNewline = normalized.endsWith("\n");
  const lines = normalized.split("\n");
  if (trailingNewline) lines.pop();
  return { lines, trailingNewline };
}
/** Build a compact unified patch from complete before/after file texts (e.g. ACP diff receipts). */
export function unifiedPatchFromTexts(oldText: string | null | undefined, newText: string): string | undefined {
  if (oldText == null) {
    if (newText.includes("\0")) return "Binary files differ";
    return wholeFilePatch(newText, "add");
  }
  if (oldText === newText) return undefined;
  if (oldText.includes("\0") || newText.includes("\0")) return "Binary files differ";
  if (newText === "") return wholeFilePatch(oldText, "delete");
  if (oldText === "") return wholeFilePatch(newText, "add");
  const oldSplit = splitPatchLines(oldText), newSplit = splitPatchLines(newText);
  const oldLines = oldSplit.lines, newLines = newSplit.lines;
  const oldLen = oldLines.length, newLen = newLines.length;
  const lineEq = (i: number, j: number) =>
    oldLines[i] === newLines[j]
    && (i === oldLen - 1 && !oldSplit.trailingNewline) === (j === newLen - 1 && !newSplit.trailingNewline);

  let prefix = 0;
  while (prefix < oldLen && prefix < newLen && lineEq(prefix, prefix)) prefix++;
  let suffix = 0;
  while (suffix < oldLen - prefix && suffix < newLen - prefix && lineEq(oldLen - 1 - suffix, newLen - 1 - suffix)) suffix++;
  const midOldLen = oldLen - prefix - suffix;
  const midNewLen = newLen - prefix - suffix;
  if (midOldLen === 0 && midNewLen === 0) return undefined;

  const midOps: PatchOp[] = [];
  const eqMid = (i: number, j: number) => lineEq(prefix + i, prefix + j);
  if (midOldLen === 0) {
    for (let j = 0; j < midNewLen; j++) midOps.push({ kind: "add", newIdx: prefix + j, text: newLines[prefix + j]! });
  } else if (midNewLen === 0) {
    for (let i = 0; i < midOldLen; i++) midOps.push({ kind: "delete", oldIdx: prefix + i, text: oldLines[prefix + i]! });
  } else {
    const maxD = Math.min(midOldLen + midNewLen, MYERS_MAX_D);
    const v = new Int32Array(2 * maxD + 1);
    const trace: Int32Array[] = [];
    let solved = false;
    for (let d = 0; d <= maxD; d++) {
      for (let k = -d; k <= d; k += 2) {
        let x: number;
        if (d === 0) x = 0;
        else if (k === -d || (k !== d && v[maxD + k - 1]! < v[maxD + k + 1]!)) x = v[maxD + k + 1]!;
        else x = v[maxD + k - 1]! + 1;
        let y = x - k;
        while (x < midOldLen && y < midNewLen && eqMid(x, y)) { x++; y++; }
        v[maxD + k] = x;
        if (x >= midOldLen && y >= midNewLen) {
          trace.push(v.slice(maxD - d, maxD + d + 1));
          solved = true;
          break;
        }
      }
      if (solved) break;
      trace.push(v.slice(maxD - d, maxD + d + 1));
    }
    if (solved) {
      let x = midOldLen, y = midNewLen;
      for (let d = trace.length - 1; d >= 1; d--) {
        const prev = trace[d - 1]!;
        const k = x - y;
        const prevK = (k === -d || (k !== d && prev[k - 1 + (d - 1)]! < prev[k + 1 + (d - 1)]!)) ? k + 1 : k - 1;
        const prevX = prev[prevK + (d - 1)]!;
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) {
          midOps.push({ kind: "context", oldIdx: prefix + x - 1, newIdx: prefix + y - 1, text: oldLines[prefix + x - 1]! });
          x--; y--;
        }
        if (x === prevX) {
          midOps.push({ kind: "add", newIdx: prefix + y - 1, text: newLines[prefix + y - 1]! });
          y--;
        } else {
          midOps.push({ kind: "delete", oldIdx: prefix + x - 1, text: oldLines[prefix + x - 1]! });
          x--;
        }
      }
      while (x > 0 && y > 0) {
        midOps.push({ kind: "context", oldIdx: prefix + x - 1, newIdx: prefix + y - 1, text: oldLines[prefix + x - 1]! });
        x--; y--;
      }
      midOps.reverse();
    } else {
      for (let i = 0; i < midOldLen; i++) midOps.push({ kind: "delete", oldIdx: prefix + i, text: oldLines[prefix + i]! });
      for (let j = 0; j < midNewLen; j++) midOps.push({ kind: "add", newIdx: prefix + j, text: newLines[prefix + j]! });
    }
  }

  // Group non-context runs with up to UNIFIED_CONTEXT lines on each side.
  const allOps: PatchOp[] = [];
  for (let i = 0; i < prefix; i++) allOps.push({ kind: "context", oldIdx: i, newIdx: i, text: oldLines[i]! });
  allOps.push(...midOps);
  for (let i = 0; i < suffix; i++) allOps.push({ kind: "context", oldIdx: oldLen - suffix + i, newIdx: newLen - suffix + i, text: oldLines[oldLen - suffix + i]! });

  const hunks: string[] = [];
  let idx = 0;
  while (idx < allOps.length) {
    while (idx < allOps.length && allOps[idx]!.kind === "context") idx++;
    if (idx >= allOps.length) break;
    const start = Math.max(0, idx - UNIFIED_CONTEXT);
    let end = idx;
    while (end < allOps.length) {
      if (allOps[end]!.kind !== "context") { end++; continue; }
      let nextChange = end;
      while (nextChange < allOps.length && allOps[nextChange]!.kind === "context") nextChange++;
      if (nextChange < allOps.length && nextChange - end <= UNIFIED_CONTEXT * 2) { end = nextChange; continue; }
      end = Math.min(allOps.length, end + UNIFIED_CONTEXT);
      break;
    }
    const slice = allOps.slice(start, end);
    let oldCount = 0, newCount = 0, firstOld: number | undefined, firstNew: number | undefined;
    for (const op of slice) {
      if (op.kind !== "add") { oldCount++; if (firstOld === undefined) firstOld = op.oldIdx; }
      if (op.kind !== "delete") { newCount++; if (firstNew === undefined) firstNew = op.newIdx; }
    }
    // For pure-insert or pure-delete hunks with 0 context, anchor at the preceding 1-based line (0 at BOF).
    let oldAnchor = 0, newAnchor = 0;
    if (firstOld === undefined || firstNew === undefined) {
      for (let p = 0; p < start; p++) {
        if (allOps[p]!.kind !== "add") oldAnchor++;
        if (allOps[p]!.kind !== "delete") newAnchor++;
      }
    }
    const oldStart = oldCount > 0 ? firstOld! + 1 : oldAnchor;
    const newStart = newCount > 0 ? firstNew! + 1 : newAnchor;
    const out = [`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`];
    for (const op of slice) {
      const marker = op.kind === "add" ? "+" : op.kind === "delete" ? "-" : " ";
      out.push(marker + op.text);
      if (op.kind === "delete" && op.oldIdx === oldLen - 1 && !oldSplit.trailingNewline) out.push("\\ No newline at end of file");
      else if (op.kind === "add" && op.newIdx === newLen - 1 && !newSplit.trailingNewline) out.push("\\ No newline at end of file");
      else if (op.kind === "context" && ((op.oldIdx === oldLen - 1 && !oldSplit.trailingNewline) || (op.newIdx === newLen - 1 && !newSplit.trailingNewline))) out.push("\\ No newline at end of file");
    }
    hunks.push(out.join("\n"));
    idx = end;
  }
  return hunks.length ? hunks.join("\n") : undefined;
}
export type RecordedPatch = { format: "unified" | "signed" | "raw" | "empty" | "binary"; hunks: WorkspaceDiffHunk[]; additions: number | null; deletions: number | null; partial: boolean; rows: number; bytes: number };
/** Engine evidence only. Never opens a path, executes Git, or invents coordinates. */
export function parseRecordedPatch(text: string, limit = 1000): RecordedPatch {
  const result: RecordedPatch = { format: "empty", hunks: [], additions: null, deletions: null, partial: false, rows: 0, bytes: utf8.encode(text).length };
  if (!text) return result;
  if (text.includes("\0") || /(?:^|\n)(?:Binary files |GIT binary patch)/.test(text)) return { ...result, format: "binary" };
  const lines = text.replace(/\r\n/g, "\n").split("\n"); if (lines.at(-1) === "") lines.pop();
  const hasHeaders = lines.some(line => /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line));
  if (!hasHeaders) {
    const signed = lines.every(line => /^[ +\\-]/.test(line)); result.format = signed ? "signed" : "raw";
    // Legacy ACP receipts can be whole old/new sides, not a minimal line diff.
    // Prefixes describe presentation only; counting them would overstate edits.
    result.additions = null; result.deletions = null;
    result.rows = lines.length + 1;
    result.hunks = [{ header: "", oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, lines: lines.slice(0, Math.max(0, limit - 1)).map(line => ({
      kind: signed ? line[0] === "+" ? "add" : line[0] === "-" ? "delete" : "context" : "meta",
      text: (signed ? line.slice(1) : line).slice(0, 4096), clipped: (signed ? line.length - 1 : line.length) > 4096, oldLine: null, newLine: null,
    })) }];
    return result;
  }
  result.format = "unified"; result.additions = 0; result.deletions = 0;
  let hunk: WorkspaceDiffHunk | undefined, old = 0, fresh = 0, oldLeft = 0, newLeft = 0, lastOld = 0, lastNew = 0;
  const finish = () => { if (hunk && (oldLeft !== 0 || newLeft !== 0)) result.partial = true; };
  for (const line of lines) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      finish(); old = Number(header[1]); fresh = Number(header[3]); oldLeft = Number(header[2] ?? 1); newLeft = Number(header[4] ?? 1);
      if (![old, fresh, oldLeft, newLeft, old + oldLeft, fresh + newLeft].every(Number.isSafeInteger)) {
        // A corrupt upstream coordinate is text, not an unbounded line number.
        return { ...parseRecordedPatch(text.replace(/^@@/gm, "@ @"), limit), partial: true };
      }
      if (old < lastOld || fresh < lastNew || oldLeft > 0 && old === 0 || newLeft > 0 && fresh === 0) result.partial = true;
      lastOld = old + oldLeft; lastNew = fresh + newLeft;
      hunk = { header: line.slice(0, 4096), oldStart: old, oldLines: oldLeft, newStart: fresh, newLines: newLeft, lines: [] };
      if (++result.rows <= limit) result.hunks.push(hunk); continue;
    }
    if (!hunk) { if (!/^(?:diff |index |--- |\+\+\+ |$)/.test(line)) result.partial = true; continue; }
    if (line.startsWith("\\")) { if (!line.startsWith("\\ No newline")) result.partial = true; continue; }
    if (!/^[ +\-]/.test(line)) { result.partial = true; continue; }
    const kind = line[0] === "+" ? "add" : line[0] === "-" ? "delete" : "context";
    const row: WorkspaceDiffLine = { kind, text: line.slice(1, 4097), clipped: line.length > 4097, oldLine: null, newLine: null };
    if (kind !== "add") { row.oldLine = old++; oldLeft--; }
    if (kind !== "delete") { row.newLine = fresh++; newLeft--; }
    if (kind === "add") result.additions!++; if (kind === "delete") result.deletions!++;
    if (++result.rows <= limit) hunk.lines.push(row);
  }
  finish();
  if (result.partial) for (const h of result.hunks) for (const row of h.lines) { row.oldLine = null; row.newLine = null; }
  return result;
}
const patchStats = new WeakMap<object, RecordedPatch>();
export function recordedPatchStats(change: { diff: string }): RecordedPatch {
  let value = patchStats.get(change); if (!value) { value = parseRecordedPatch(change.diff, 0); patchStats.set(change, value); } return value;
}
export type RecordedEdit = { entry: RunEntry; index: number; path: string; diff: string; partial: boolean; stats: RecordedPatch };
export function recordedEdits(entries: RunEntry[]): { edits: RecordedEdit[]; unavailable: number; childEdits: number; partial: boolean } {
  const edits: RecordedEdit[] = []; let unavailable = 0, childEdits = 0, partial = false;
  for (const entry of entries) {
    if (entry.scope) { childEdits += entry.changes?.length ?? 0; continue; }
    if (entry.status !== "done") { if (entry.changes?.length) unavailable += entry.changes.length; continue; }
    if (!entry.changes?.length) { if (entry.kind === "tool" && /^(?:Edit|Write|apply_patch|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content)$/i.test(entry.name ?? "")) unavailable++; continue; }
    partial ||= entry.truncated === true;
    if (entry.truncated && entry.changes.length >= 20) unavailable++;
    entry.changes.forEach((change, index) => {
      if (!change.path || change.path.length >= 2048 || /[\x00-\x1f\x7f]/.test(change.path)) { unavailable++; partial = true; return; }
      const protectedPath = isCredentialStylePath(change.path);
      const stats = protectedPath ? { format: "empty" as const, hunks: [], additions: null, deletions: null, partial: false, rows: 0, bytes: 0 } : recordedPatchStats(change);
      // Capture-budget exhaustion can retain proposal content with a final
      // status. No step in a truncated entry is a trusted annotation anchor.
      edits.push({ entry, index, ...change, partial: stats.partial || !!entry.truncated, stats });
    });
  }
  return { edits, unavailable, childEdits, partial };
}
/** Relative paths may refer to different shell directories: never merge them. */
export function recordedFileIdentity(edit: RecordedEdit): string {
  return /^(?:\/|[A-Za-z]:[\\/])/.test(edit.path) ? edit.path : `${edit.entry.seq}\0${edit.path}`;
}
export function summarizeRecordedChanges(entries: RunEntry[]) {
  const result = recordedEdits(entries), files = new Set(result.edits.map(recordedFileIdentity));
  return { files: files.size, edits: result.edits.length, additions: result.edits.some(edit => edit.stats.additions === null) ? null : result.edits.reduce((n, edit) => n + edit.stats.additions!, 0),
    deletions: result.edits.some(edit => edit.stats.deletions === null) ? null : result.edits.reduce((n, edit) => n + edit.stats.deletions!, 0),
    unavailable: result.unavailable, childEdits: result.childEdits, partial: result.partial || result.edits.some(edit => edit.partial) };
}
