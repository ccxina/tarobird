import { expect, it } from "vitest";
import { workbenchReceiptSchema, workbenchRequestShapeError } from "../../src/client-protocol/workbench.js";
import { applyDesignFiles, designTextFile, emptyDesign } from "../src/workbench-design.js";
import { memoryDesign } from "./design-session-fixture.js";

const baseReceipt = { requestId: "fixture", status: "success", target: { deviceId: "device", windowId: "window", tabId: "design" } };
const longPaths = Array.from({ length: 402 }, (_, index) => `project/${"长".repeat(473)}${String(index).padStart(4, "0")}.txt`);
const file = designTextFile("fixture");
function fixture() {
  return memoryDesign(applyDesignFiles(emptyDesign("design"), Object.fromEntries(longPaths.map(path => [path, { base64: file.base64, contentType: file.contentType }]))));
}

it("returns every file exactly once in bounded directory receipts", async () => {
  const { session } = fixture();
  type Page = { files: Record<string, unknown>; next?: { afterPath: string; revision: number } };
  const collected: string[] = [];
  let next: Page["next"];
  do {
    const { result, revision } = await session.read(next ?? {});
    expect(workbenchReceiptSchema.safeParse({ ...baseReceipt, revision, result }).success).toBe(true);
    const page = result as Page;
    collected.push(...Object.keys(page.files));
    next = page.next;
    if (next) expect(workbenchRequestShapeError({ operation: "design.read", payload: next })).toBeUndefined();
  } while (next);
  expect([...collected].sort()).toEqual(Object.keys(session.document.files).sort());
});

it("pages history rows and their oversized changed-path lists", async () => {
  const { session, store } = fixture();
  const timestamp = "2026-12-01T01:00:00.000Z";
  const author = { by: "human" as const, user: { id: "fixture", name: "Fixture" }, revision: 1, first: timestamp, at: timestamp };
  store.history = { schema: 1, revision: 0, baseRevision: 0, base: {}, objects: {}, next: 3, versions: [
    { ...author, n: 1, changes: { "project/tiny.txt": file.sha256 } },
    { ...author, n: 2, changes: Object.fromEntries(longPaths.map(path => [path, file.sha256])) },
  ] };
  type Cursor = { version: number; afterPath: string; revision: number };
  type HistoryPage = { rows: { n: number; files: { path: string }[]; nextFiles?: Cursor }[]; more: boolean; nextBefore?: number };
  const first = await session.historyList({}, true);
  expect(workbenchReceiptSchema.safeParse({ ...baseReceipt, ...first }).success).toBe(true);
  const page = first.result as HistoryPage;
  expect(page).toMatchObject({ more: true, nextBefore: 2 });
  const paths = page.rows[0]!.files.map(file => file.path);
  let next = page.rows[0]!.nextFiles;
  expect(next).toBeDefined();
  while (next) {
    expect(workbenchRequestShapeError({ operation: "design.history.list", payload: next })).toBeUndefined();
    const slice = await session.historyList(next, true);
    expect(workbenchReceiptSchema.safeParse({ ...baseReceipt, ...slice }).success).toBe(true);
    const row = (slice.result as HistoryPage).rows[0]!;
    paths.push(...row.files.map(file => file.path));
    next = row.nextFiles;
  }
  expect(paths).toEqual(longPaths);
  expect((await session.historyList({ before: page.nextBefore }, true)).result.rows.map(row => row.n)).toEqual([1]);
});

it("uses the byte budget before the default history item count", async () => {
  const { session, store } = fixture();
  const at = "2026-12-01T01:00:00.000Z";
  const changes = Object.fromEntries(longPaths.slice(0, 30).map(path => [path, file.sha256]));
  store.history = { schema: 1, revision: 0, baseRevision: 0, base: {}, objects: {}, next: 26, versions:
    Array.from({ length: 25 }, (_, index) => ({ n: index + 1, revision: 1, first: at, at, by: "human", user: { id: "fixture", name: "Fixture" }, changes })) };
  const rows: number[] = [];
  let before: number | undefined;
  do {
    const value = await session.historyList({ before }, true);
    expect(workbenchReceiptSchema.safeParse({ ...baseReceipt, ...value }).success).toBe(true);
    rows.push(...value.result.rows.map(row => row.n));
    before = value.result.nextBefore;
  } while (before !== undefined);
  expect(rows).toEqual(Array.from({ length: 25 }, (_, index) => 25 - index));
  // The local history panel consumes the full model and does not use RPC limits.
  expect((await session.historyList({})).result.rows).toHaveLength(25);
});

it("rejects a directory continuation after the listed document changes", async () => {
  const { session, store } = fixture();
  const original = (await session.read({})).result as { next: { afterPath: string; revision: number } };
  store.design.revision++;
  await expect(session.read(original.next)).rejects.toThrow("design_revision_conflict");
});
