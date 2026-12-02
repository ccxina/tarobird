import type { RunEntry } from "../client-protocol/run.js";
import type { WorkspaceDiffHunk, WorkspaceDiffLine } from "../client-protocol/workspace-diff.js";
import { isCredentialStylePath } from "../runtime/credential-files.js";

const utf8 = new TextEncoder();
export const RECORDED_DIFF_MAX_CHARS = 32768;
const MAX_DIFF_INPUT_CHARS = 4 * 1024 * 1024;
export const generatedChange = (file: string) => /(?:^|[\\/])(?:node_modules|dist|build|coverage|vendor)[\\/]/i.test(file) || /(?:^|[\\/])(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|Gemfile\.lock|poetry\.lock|uv\.lock)$|\.(?:min\.(?:js|css)|map|generated\.[^/]+)$/i.test(file);

function countPatchLines(text: string): { count: number; trailingNewline: boolean } {
  if (!text) return { count: 0, trailingNewline: true };
  let count = 1;
  const endsNl = text.charCodeAt(text.length - 1) === 10;
  const limit = endsNl ? text.length - 1 : text.length;
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return { count, trailingNewline: endsNl };
}

const NO_NEWLINE_MARKER = "\\ No newline at end of file";

type BoundedPatchBuffer = { parts: string[]; chars: number; maxChars: number; truncated: boolean };
function appendBoundedLine(buf: BoundedPatchBuffer, line: string): boolean {
  const add = (buf.parts.length ? 1 : 0) + line.length;
  if (buf.chars + add > buf.maxChars) {
    buf.truncated = true;
    return false;
  }
  buf.parts.push(line);
  buf.chars += add;
  return true;
}

/** Emit a diff line atomically with its trailing no-newline marker when required so
 *  truncation can never drop only the marker while leaving hunk counts fulfilled. */
function appendBoundedLineWithNoNl(buf: BoundedPatchBuffer, line: string, noNewline: boolean): boolean {
  const sep1 = buf.parts.length ? 1 : 0;
  const total = sep1 + line.length + (noNewline ? 1 + NO_NEWLINE_MARKER.length : 0);
  if (buf.chars + total > buf.maxChars) {
    buf.truncated = true;
    return false;
  }
  buf.parts.push(line);
  if (noNewline) buf.parts.push(NO_NEWLINE_MARKER);
  buf.chars += total;
  return true;
}

function finalizeBoundedPatch(buf: BoundedPatchBuffer): string {
  // If truncation prevented even a single diff line from fitting after the hunk header,
  // return "" so recordedEdits reports unavailable/partial instead of a content-less header.
  if (buf.truncated && buf.parts.length <= 1) return "";
  return buf.parts.join("\n");
}

function streamRawTextLines(text: string, prefixChar: "+" | "-", buf: BoundedPatchBuffer): boolean {
  if (!text) return true;
  const endsNl = text.charCodeAt(text.length - 1) === 10;
  const limit = endsNl ? text.length - 1 : text.length;
  let pos = 0;
  while (pos <= limit) {
    const nl = text.indexOf("\n", pos);
    const isLast = nl === -1 || nl >= limit;
    const end = nl === -1 || nl > limit ? limit : nl;
    const cr = end > pos && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
    if (!appendBoundedLineWithNoNl(buf, prefixChar + text.slice(pos, cr), isLast && !endsNl)) return false;
    if (isLast) break;
    pos = nl + 1;
  }
  return true;
}

/** Native add/delete receipts contain the complete side, not a unified patch. */
export function wholeFilePatch(text: string, side: "add" | "delete", maxChars?: number): string {
  const { count, trailingNewline } = countPatchLines(text);
  const header = side === "add" ? `@@ -0,0 +${count ? 1 : 0},${count} @@` : `@@ -${count ? 1 : 0},${count} +0,0 @@`;
  if (maxChars === undefined) {
    const lines = text ? text.replace(/\r\n/g, "\n").split("\n") : [];
    if (text.endsWith("\n")) lines.pop();
    const out: string[] = [header];
    const sign = side === "add" ? "+" : "-";
    for (let i = 0; i < lines.length; i++) out.push(sign + lines[i]!);
    if (text && !trailingNewline) out.push(NO_NEWLINE_MARKER);
    return out.join("\n");
  }
  const buf: BoundedPatchBuffer = { parts: [], chars: 0, maxChars, truncated: false };
  if (!appendBoundedLine(buf, header)) return "";
  streamRawTextLines(text, side === "add" ? "+" : "-", buf);
  return finalizeBoundedPatch(buf);
}

type DiffEdit = { kind: "delete" | "add"; oldIdx: number; newIdx: number };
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

function emitPureInsertOrDeleteHunk(
  oldLines: string[],
  oldTrailingNl: boolean,
  newLines: string[],
  newTrailingNl: boolean,
  prefix: number,
  suffix: number,
  maxChars: number,
  lineOffset: number,
): string {
  const oldLen = oldLines.length, newLen = newLines.length;
  const midOldLen = oldLen - prefix - suffix;
  const midNewLen = newLen - prefix - suffix;
  const leadStart = Math.max(0, prefix - UNIFIED_CONTEXT);
  const leadCount = prefix - leadStart;
  const trailCount = Math.min(suffix, UNIFIED_CONTEXT);
  const oldCount = leadCount + midOldLen + trailCount;
  const newCount = leadCount + midNewLen + trailCount;
  const oldStart = oldCount > 0 ? lineOffset + leadStart + 1 : lineOffset + leadStart;
  const newStart = newCount > 0 ? lineOffset + leadStart + 1 : lineOffset + leadStart;
  const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
  const buf: BoundedPatchBuffer = { parts: [], chars: 0, maxChars, truncated: false };
  if (!appendBoundedLine(buf, header)) return "";

  for (let i = leadStart; i < prefix; i++) {
    if (!appendBoundedLine(buf, " " + oldLines[i]!)) return finalizeBoundedPatch(buf);
  }
  for (let i = prefix; i < prefix + midOldLen; i++) {
    if (!appendBoundedLineWithNoNl(buf, "-" + oldLines[i]!, i === oldLen - 1 && !oldTrailingNl)) return finalizeBoundedPatch(buf);
  }
  for (let j = prefix; j < prefix + midNewLen; j++) {
    if (!appendBoundedLineWithNoNl(buf, "+" + newLines[j]!, j === newLen - 1 && !newTrailingNl)) return finalizeBoundedPatch(buf);
  }
  const oldTrailStart = oldLen - suffix;
  const newTrailStart = newLen - suffix;
  for (let k = 0; k < trailCount; k++) {
    const oi = oldTrailStart + k, ni = newTrailStart + k;
    const noNl = (oi === oldLen - 1 && !oldTrailingNl) || (ni === newLen - 1 && !newTrailingNl);
    if (!appendBoundedLineWithNoNl(buf, " " + oldLines[oi]!, noNl)) return finalizeBoundedPatch(buf);
  }
  return finalizeBoundedPatch(buf);
}

/** Trim unchanged whole-line prefix/suffix on multi-megabyte texts without allocating full line arrays. */
function narrowLargeDiffWindow(oldText: string, newText: string): { oldWin: string; newWin: string; lineOffset: number } | undefined {
  const oldCharLen = oldText.length, newCharLen = newText.length;
  const minCharLen = Math.min(oldCharLen, newCharLen);
  let p = 0;
  while (p < minCharLen && oldText.charCodeAt(p) === newText.charCodeAt(p)) p++;
  const prefixCharEnd = p === 0 ? 0 : oldText.lastIndexOf("\n", p - 1) + 1;

  const maxSuffix = Math.min(oldCharLen - prefixCharEnd, newCharLen - prefixCharEnd);
  let s = 0;
  while (s < maxSuffix && oldText.charCodeAt(oldCharLen - 1 - s) === newText.charCodeAt(newCharLen - 1 - s)) s++;
  const rawOldSuffixStart = oldCharLen - s;
  const rawNewSuffixStart = newCharLen - s;
  let suffixCharLen = 0;
  if (s > 0) {
    const oldAtLineStart = rawOldSuffixStart === prefixCharEnd || oldText.charCodeAt(rawOldSuffixStart - 1) === 10;
    const newAtLineStart = rawNewSuffixStart === prefixCharEnd || newText.charCodeAt(rawNewSuffixStart - 1) === 10;
    if (oldAtLineStart && newAtLineStart) {
      suffixCharLen = s;
    } else {
      const nl = oldText.indexOf("\n", rawOldSuffixStart);
      suffixCharLen = nl === -1 ? 0 : oldCharLen - (nl + 1);
    }
  }

  const oldMidEnd = oldCharLen - suffixCharLen;
  const newMidEnd = newCharLen - suffixCharLen;
  if ((oldMidEnd - prefixCharEnd) + (newMidEnd - prefixCharEnd) > MAX_DIFF_INPUT_CHARS) return undefined;

  let prefixLines = 0;
  for (let i = 0; i < prefixCharEnd; i++) {
    if (oldText.charCodeAt(i) === 10) prefixLines++;
  }
  let winStart = prefixCharEnd;
  let leadLines = 0;
  while (winStart > 0 && leadLines < UNIFIED_CONTEXT) {
    const prevNl = winStart >= 2 ? oldText.lastIndexOf("\n", winStart - 2) : -1;
    winStart = prevNl === -1 ? 0 : prevNl + 1;
    leadLines++;
  }
  let pos = oldMidEnd;
  let trailLines = 0;
  while (pos < oldCharLen && trailLines < UNIFIED_CONTEXT) {
    const nl = oldText.indexOf("\n", pos);
    if (nl === -1) { pos = oldCharLen; trailLines++; break; }
    pos = nl + 1;
    trailLines++;
  }
  const trailChars = pos - oldMidEnd;
  const oldWin = oldText.slice(winStart, oldMidEnd + trailChars);
  const newWin = newText.slice(winStart, newMidEnd + trailChars);
  if (oldWin.length + newWin.length > MAX_DIFF_INPUT_CHARS) return undefined;
  return { oldWin, newWin, lineOffset: prefixLines - leadLines };
}

function unifiedPatchForWindow(oldText: string, newText: string, maxChars: number, lineOffset: number): string | undefined {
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

  if (midOldLen === 0 || midNewLen === 0) {
    return emitPureInsertOrDeleteHunk(oldLines, oldSplit.trailingNewline, newLines, newSplit.trailingNewline, prefix, suffix, maxChars, lineOffset);
  }

  const eqMid = (i: number, j: number) => lineEq(prefix + i, prefix + j);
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

  if (!solved) {
    // Beyond the bounded Myers edit distance, we cannot distinguish unchanged interior lines from
    // edits without guessing. Return "" so recordedEdits keeps the file path and marks counts and
    // patch content unavailable/partial instead of reporting unchanged lines as deletions/additions.
    return "";
  }

  // O(d) backtracking: skip diagonal snakes in O(1) and record only the <= MYERS_MAX_D edit steps.
  const edits: DiffEdit[] = [];
  let x = midOldLen, y = midNewLen;
  for (let d = trace.length - 1; d >= 1; d--) {
    const prev = trace[d - 1]!;
    const k = x - y;
    const prevK = (k === -d || (k !== d && prev[k - 1 + (d - 1)]! < prev[k + 1 + (d - 1)]!)) ? k + 1 : k - 1;
    const prevX = prev[prevK + (d - 1)]!;
    const prevY = prevX - prevK;
    edits.push({ kind: prevK === k + 1 ? "add" : "delete", oldIdx: prefix + prevX, newIdx: prefix + prevY });
    x = prevX;
    y = prevY;
  }
  edits.reverse();
  if (!edits.length) return undefined;

  const editOldEnd = (e: DiffEdit) => e.kind === "delete" ? e.oldIdx + 1 : e.oldIdx;
  const editNewEnd = (e: DiffEdit) => e.kind === "add" ? e.newIdx + 1 : e.newIdx;

  // Stream hunks directly from oldLines/newLines within the maxChars budget.
  const buf: BoundedPatchBuffer = { parts: [], chars: 0, maxChars, truncated: false };
  let eIdx = 0;
  while (eIdx < edits.length) {
    let eEnd = eIdx;
    while (eEnd + 1 < edits.length && edits[eEnd + 1]!.oldIdx - editOldEnd(edits[eEnd]!) <= UNIFIED_CONTEXT * 2) {
      eEnd++;
    }
    const first = edits[eIdx]!, last = edits[eEnd]!;
    const ctxBefore = Math.min(UNIFIED_CONTEXT, first.oldIdx, first.newIdx);
    const hunkOldStartIdx = first.oldIdx - ctxBefore;
    const hunkNewStartIdx = first.newIdx - ctxBefore;
    const ctxAfter = Math.min(UNIFIED_CONTEXT, oldLen - editOldEnd(last), newLen - editNewEnd(last));
    const hunkOldEndIdx = editOldEnd(last) + ctxAfter;
    const hunkNewEndIdx = editNewEnd(last) + ctxAfter;
    const oldCount = hunkOldEndIdx - hunkOldStartIdx;
    const newCount = hunkNewEndIdx - hunkNewStartIdx;
    const oldStart = oldCount > 0 ? lineOffset + hunkOldStartIdx + 1 : lineOffset + hunkOldStartIdx;
    const newStart = newCount > 0 ? lineOffset + hunkNewStartIdx + 1 : lineOffset + hunkNewStartIdx;
    const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;

    if (!appendBoundedLine(buf, header)) {
      // Truncated at a hunk boundary: drop any trailing marker and one content line from the
      // previous complete hunk so parseRecordedPatch reliably marks the patch partial.
      while (buf.parts.length > 1 && buf.parts[buf.parts.length - 1] === NO_NEWLINE_MARKER) buf.parts.pop();
      if (buf.parts.length > 1) buf.parts.pop();
      else return "";
      break;
    }

    let o = hunkOldStartIdx, n = hunkNewStartIdx;
    let stopped = false;
    for (let i = eIdx; i <= eEnd; i++) {
      const e = edits[i]!;
      while (o < e.oldIdx) {
        const noNl = (o === oldLen - 1 && !oldSplit.trailingNewline) || (n === newLen - 1 && !newSplit.trailingNewline);
        if (!appendBoundedLineWithNoNl(buf, " " + oldLines[o]!, noNl)) { stopped = true; break; }
        o++; n++;
      }
      if (stopped) break;
      if (e.kind === "delete") {
        if (!appendBoundedLineWithNoNl(buf, "-" + oldLines[o]!, o === oldLen - 1 && !oldSplit.trailingNewline)) { stopped = true; break; }
        o++;
      } else {
        if (!appendBoundedLineWithNoNl(buf, "+" + newLines[n]!, n === newLen - 1 && !newSplit.trailingNewline)) { stopped = true; break; }
        n++;
      }
    }
    if (stopped) break;
    while (o < hunkOldEndIdx) {
      const noNl = (o === oldLen - 1 && !oldSplit.trailingNewline) || (n === newLen - 1 && !newSplit.trailingNewline);
      if (!appendBoundedLineWithNoNl(buf, " " + oldLines[o]!, noNl)) { stopped = true; break; }
      o++; n++;
    }
    if (stopped) break;
    eIdx = eEnd + 1;
  }
  return buf.parts.length ? finalizeBoundedPatch(buf) : undefined;
}

/** Build a compact, bounded unified patch from complete before/after file texts (e.g. ACP diff receipts). */
export function unifiedPatchFromTexts(oldText: string | null | undefined, newText: string, maxChars = RECORDED_DIFF_MAX_CHARS): string | undefined {
  if (oldText == null) {
    if (newText.includes("\0")) return "Binary files differ";
    return wholeFilePatch(newText, "add", maxChars);
  }
  if (oldText === newText) return undefined;
  if (oldText.includes("\0") || newText.includes("\0")) return "Binary files differ";
  if (newText === "") return wholeFilePatch(oldText, "delete", maxChars);
  if (oldText === "") return wholeFilePatch(newText, "add", maxChars);

  // Guard multi-megabyte inputs: narrow unchanged prefix/suffix in O(N) without splitting the whole file.
  // Localized edits inside a large file produce exact unified hunks; true multi-megabyte body rewrites
  // return "" so recordedEdits preserves the file path and marks content/counts unavailable rather than
  // mislabeling unchanged prefix lines as deletions.
  if (oldText.length + newText.length > MAX_DIFF_INPUT_CHARS) {
    const narrowed = narrowLargeDiffWindow(oldText, newText);
    if (!narrowed) return "";
    return unifiedPatchForWindow(narrowed.oldWin, narrowed.newWin, maxChars, narrowed.lineOffset);
  }
  return unifiedPatchForWindow(oldText, newText, maxChars, 0);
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
      const emptyEvidence = !protectedPath && stats.format === "empty";
      const editPartial = stats.partial || !!entry.truncated || emptyEvidence;
      if (emptyEvidence) unavailable++;
      if (editPartial) partial = true;
      // Capture-budget exhaustion can retain proposal content with a final
      // status. No step in a truncated entry is a trusted annotation anchor.
      edits.push({ entry, index, ...change, partial: editPartial, stats });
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
