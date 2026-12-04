import { describe, it, expect, vi } from "vitest";
import { emptyBoard, type BoardDocument, type BoardScene } from "../src/workbench-model.js";
import { BoardSession, patchBoardScene, type BoardAdapter } from "../src/workbench-board.js";

const create: BoardAdapter["create"] = values => values.map(value => ({ ...value, version: 1, isDeleted: false }));
const scene = (): BoardScene => ({ elements: [{ id: "existing", type: "rectangle", x: 10, y: 10, width: 80, height: 50, version: 1 }], appState: {} });
const added = { op: "add", id: "new", type: "rectangle", x: 100, y: 20 };
function fixture(save?: (expected: number, document: BoardDocument) => Promise<void>) {
  const document = { ...emptyBoard("board"), scene: scene() }, writes: BoardDocument[] = [], shown: BoardDocument[] = [];
  let persisted = 0;
  const persist = vi.fn(async (expected: number, value: BoardDocument) => {
    if (save) await save(expected, value);
    expect(expected).toBe(persisted); expect(value.revision).toBe(expected + 1);
    persisted = value.revision; writes.push(structuredClone(value));
  });
  const session = new BoardSession(document, persist, { create, apply: value => shown.push(structuredClone(value)), selection: () => ["existing", "unrelated"] });
  session.setWritable(true); return { session, persist, writes, shown };
}
describe("whiteboard restricted patch", () => {
  it("edits stable ids and preserves unrelated elements, rejecting an invalid atomic tail", () => {
    const before = scene(), next = patchBoardScene(before, [added], create);
    expect(next.elements[0]).toEqual(before.elements[0]); expect(next.elements[1].id).toBe("new"); expect(before.elements).toHaveLength(1);
    expect(() => patchBoardScene(before, [added, { op: "delete", id: "missing" }], create)).toThrow("whiteboard_element_missing"); expect(before.elements).toHaveLength(1);
  });
  it("refuses injected keys, URLs, duplicate identities and protected elements", () => {
    expect(() => patchBoardScene(scene(), [{ ...added, link: "javascript:alert(1)" }], create)).toThrow();
    expect(() => patchBoardScene(scene(), [{ ...added, id: "existing" }], create)).toThrow("whiteboard_element_exists");
    const locked = scene(); locked.elements[0].locked = true;
    expect(() => patchBoardScene(locked, [{ op: "update", id: "existing", changes: { x: 30 } }], create)).toThrow("whiteboard_element_locked");
    expect(() => patchBoardScene(scene(), [{ op: "update", id: "existing", changes: { id: "other" } }], create)).toThrow();
    expect(() => patchBoardScene(scene(), [{ op: "add", id: "text", type: "text", text: "bad font", fontFamily: 4 }], create)).toThrow();
  });
  it("cleans dangling line bindings and rejects binding to a missing element", () => {
    const value = scene(); value.elements.push({ id: "arrow", type: "arrow", startBinding: { elementId: "existing", gap: 0, focus: 0 }, endBinding: null });
    const next = patchBoardScene(value, [{ op: "delete", id: "existing" }], create);
    expect(next.elements[0].startBinding).toBeNull();
    expect(() => patchBoardScene(scene(), [{ ...added, type: "arrow", startBinding: { elementId: "missing", gap: 0, focus: 0 } }], create)).toThrow("whiteboard_binding_missing");
  });
  it("moves connected endpoints and bound labels with a shape while preserving a connector's intermediate route", () => {
    const value = scene(); value.elements.push({ id: "line", type: "arrow", x: 100, y: 40, points: [[0, 0], [40, 50], [100, 0]], startBinding: { elementId: "existing", focus: 0, gap: 10 }, angle: 0 }, { id: "text", type: "text", x: 20, y: 20, width: 40, height: 20, containerId: "existing" });
    const result = patchBoardScene(value, [{ op: "update", id: "existing", changes: { x: 60, y: 30 } }], create);
    expect(result.elements[1]).toMatchObject({ x: 150, y: 60, points: [[0, 0], [-10, 30], [50, -20]] });
    expect(result.elements[2]).toMatchObject({ x: 70, y: 40 });
  });
  it("deleting an unrelated element leaves existing binding lists and element versions exactly unchanged", () => {
    const value = scene(); value.elements.push({ id: "other", type: "rectangle", x: 200, y: 100, width: 100, height: 100, version: 7, boundElements: [{ id: "text", type: "text" }] }, { id: "text", type: "text", x: 220, y: 110, containerId: "other", text: "keep", version: 4 });
    const next = patchBoardScene(value, [{ op: "delete", id: "existing" }], create);
    expect(next.elements).toEqual(value.elements.slice(1));
  });
});
describe("whiteboard revision and save boundary", () => {
  it("does not turn editor defaults on opening into a content edit or undo entry", async () => {
    const { session, persist } = fixture(), normalized = scene(); normalized.appState = { scrollX: 0, scrollY: 0, zoom: { value: 1 } }; normalized.elements[0].index = "a0";
    expect(session.initializeView(normalized, {})).toBe(true); await session.flush();
    expect(session.document.revision).toBe(0); expect(session.document.undo).toEqual([]); expect(persist).not.toHaveBeenCalled();
    const other = fixture(), changed = scene(); changed.elements[0].x = 400;
    expect(other.session.initializeView(changed, {})).toBe(false); other.session.local(changed, {}); await other.session.flush(); expect(other.session.document.revision).toBe(1);
  });
  it("treats restored empty hand-drawn bindings as a no-op without hiding binding or geometry edits", async () => {
    const { session, persist } = fixture(); session.document.scene.elements[0].boundElements = null;
    const restored = structuredClone(session.document.scene); restored.elements[0].boundElements = [];
    expect(session.initializeView(restored, {})).toBe(true);
    session.local(restored, {}); await session.flush();
    expect(session.document.revision).toBe(0); expect(session.document.undo).toEqual([]); expect(persist).not.toHaveBeenCalled();
    for (const change of [{ boundElements: [{ id: "label", type: "text" }] }, { boundElements: [], x: 90 }]) {
      const other = fixture(); other.session.document.scene.elements[0].boundElements = null;
      const edited = structuredClone(other.session.document.scene); Object.assign(edited.elements[0], change);
      expect(other.session.initializeView(edited, {})).toBe(false);
      other.session.local(edited, {}); await other.session.flush();
      expect(other.session.document.revision).toBe(1); expect(other.persist).toHaveBeenCalledTimes(1);
    }
  });
  it("only returns applied after the actual save, deduplicates matching retries and rejects changed requests", async () => {
    let release!: () => void; const gate = new Promise<void>(resolve => release = resolve);
    const { session, persist, shown } = fixture(() => gate);
    let done = false; const request = { requestId: "request", expectedRevision: 0, ops: [added] };
    const pending = session.apply(request).then(value => { done = true; return value; });
    await vi.waitFor(() => expect(shown).toHaveLength(1)); expect(done).toBe(false);
    release(); expect(await pending).toMatchObject({ status: "applied", revision: 1, saved: true });
    expect(await session.apply(request)).toMatchObject({ status: "applied", revision: 1, saved: true, result: { duplicate: true } });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(await session.apply({ ...request, ops: [{ ...added, x: 999 }] })).toMatchObject({ status: "conflict", error: "whiteboard_request_conflict" });
  });
  it("keeps failed-save changes visible and retries the same revision without repeating its effect", async () => {
    let fails = true;
    const { session, shown, writes } = fixture(async () => { if (fails) throw new Error("disk_full"); });
    const request = { requestId: "request", expectedRevision: 0, ops: [added] };
    expect(await session.apply(request)).toMatchObject({ status: "applied_not_saved", revision: 1, saved: false, error: "disk_full" });
    expect(shown).toHaveLength(1); expect(writes).toHaveLength(0);
    fails = false;
    expect(await session.apply(request)).toMatchObject({ status: "applied", revision: 1, saved: true });
    expect(shown).toHaveLength(1); expect(writes).toHaveLength(1); expect(session.document.scene.elements).toHaveLength(2);
  });
  it("flushes manual changes before checking a Bot base revision without overwriting them", async () => {
    const { session, shown } = fixture(), manual = scene(); manual.elements[0].x = 55;
    session.local(manual, {});
    expect(await session.apply({ requestId: "request", expectedRevision: 0, ops: [added] })).toMatchObject({ status: "conflict", revision: 1 });
    expect(session.document.scene.elements[0].x).toBe(55); expect(shown).toHaveLength(0);
    const read = await session.read(); expect(read.selection).toEqual(["existing"]); expect(read.document.revision).toBe(1);
  });
  it("retains user input that arrives during an asynchronous save as its own next revision", async () => {
    let release!: () => void; const gate = new Promise<void>(resolve => release = resolve); let first = true;
    const { session, writes } = fixture(async () => { if (first) { first = false; await gate; } });
    const firstScene = scene(); firstScene.elements[0].x = 50; session.local(firstScene, {});
    const saving = session.flush(); await vi.waitFor(() => expect(session.document.revision).toBe(1));
    const newer = scene(); newer.elements[0].x = 100; session.local(newer, {});
    release(); await saving; expect(session.dirty()).toBe(true);
    await session.flush(); expect(session.document.revision).toBe(2); expect(session.document.scene.elements[0].x).toBe(100); expect(writes).toHaveLength(2);
  });
  it("rejecting a new unsupported editor edit can restore a valid unsaved gesture without losing it", async () => {
    const { session, shown, writes } = fixture(), draft = scene(); draft.elements[0].x = 77;
    session.local(draft, {}); session.restoreView();
    expect(shown[0].scene.elements[0].x).toBe(77); expect(writes).toHaveLength(0); expect(session.dirty()).toBe(true);
    session.dispose(); await session.flush(); expect(writes[0].scene.elements[0].x).toBe(77);
  });
  it("makes Bot patches single undo/redo steps and preserves the original drawing", async () => {
    const { session } = fixture();
    await session.apply({ requestId: "patch", expectedRevision: 0, ops: [added, { op: "update", id: "existing", changes: { x: 70 } }] });
    expect(await session.undo({ requestId: "undo", expectedRevision: 1 })).toMatchObject({ status: "applied", revision: 2 });
    expect(session.document.scene).toEqual(scene());
    expect(await session.redo({ requestId: "redo", expectedRevision: 2 })).toMatchObject({ status: "applied", revision: 3 });
    expect(session.document.scene.elements).toHaveLength(2); expect(session.document.scene.elements[0].x).toBe(70);
  });
  it("rejects unavailable and read-only boards without applying or saving", async () => {
    const { session, persist, shown } = fixture(); session.setWritable(false);
    expect(await session.apply({ requestId: "no", expectedRevision: 0, ops: [added] })).toMatchObject({ status: "not_executed", error: "whiteboard_read_only" });
    session.setWritable(true); session.dispose();
    expect(await session.apply({ requestId: "no", expectedRevision: 0, ops: [added] })).toMatchObject({ status: "not_executed", error: "whiteboard_closed" });
    expect(persist).not.toHaveBeenCalled(); expect(shown).toHaveLength(0);
  });
  it("rechecks cancellation after asynchronous preparation and fences queued work across reopening", async () => {
    const { session, shown } = fixture(); let checks = 0;
    expect(await session.apply({ requestId: "cancelled", expectedRevision: 0, ops: [added], assertActive: () => { if (++checks > 1) throw new Error("workbench_cancelled"); } })).toMatchObject({ status: "not_executed", error: "workbench_cancelled" });
    const stale = session.apply({ requestId: "stale", expectedRevision: 0, ops: [added] });
    session.dispose(); session.activate();
    expect(await stale).toMatchObject({ status: "not_executed", error: "whiteboard_closed" }); expect(shown).toHaveLength(0);
  });
  it("maintains connector backlinks when a Bot adds an arrow, so later manual movement keeps the connection", () => {
    const linked = patchBoardScene(scene(), [{ ...added, type: "arrow", startBinding: { elementId: "existing", focus: 0, gap: 1 } }], create);
    expect(linked.elements[0].boundElements).toEqual([{ id: "new", type: "arrow" }]);
    const detached = patchBoardScene(linked, [{ op: "delete", id: "new" }], create);
    expect(detached.elements[0].boundElements ?? []).toEqual([]);
  });
  it("re-measures auto-resizing text on text/font patches while preserving explicitly sized wrapping (#337)", () => {
    const measureLine = (line: string, fontSize: number, fontFamily: number) => {
      const factor = fontFamily === 7 ? 1.15 : 1;
      let width = 0;
      for (const ch of line) width += (/[\u3000-\u9fff]/.test(ch) ? fontSize : fontSize * 0.6) * factor;
      return width;
    };
    const measuringCreate: BoardAdapter["create"] = values => values.flatMap(value => {
      if (value.type === "text") {
        const text = String(value.text ?? ""), fontSize = Number(value.fontSize ?? 20), fontFamily = Number(value.fontFamily ?? 5);
        const lineHeight = Number(value.lineHeight ?? (fontFamily === 7 ? 1.35 : 1.25));
        const lines = text.split("\n");
        const width = Math.max(...lines.map(line => measureLine(line, fontSize, fontFamily)), 1);
        const height = lines.length * fontSize * lineHeight;
        return [{ ...value, text, originalText: text, fontSize, fontFamily, lineHeight, width, height, autoResize: true, containerId: null, version: 1, isDeleted: false }];
      }
      if (value.label && typeof value.label === "object" && !Array.isArray(value.label)) {
        const label = value.label as Record<string, unknown>;
        const raw = String(label.text ?? ""), fontSize = Number(label.fontSize ?? 20), fontFamily = Number(label.fontFamily ?? 5);
        const lineHeight = Number(label.lineHeight ?? (fontFamily === 7 ? 1.35 : 1.25));
        const maxWidth = value.type === "arrow"
          ? Math.max(Number(value.width) * 0.7, fontSize * 11)
          : Math.max(10, Number(value.width) - 10);
        const wrapped: string[] = [];
        for (const para of raw.split("\n")) {
          let current = "";
          for (const ch of para) {
            if (current && measureLine(current + ch, fontSize, fontFamily) > maxWidth) { wrapped.push(current); current = ch; }
            else current += ch;
          }
          wrapped.push(current);
        }
        const text = wrapped.join("\n");
        const width = Math.max(...wrapped.map(line => measureLine(line, fontSize, fontFamily)), 1);
        const height = wrapped.length * fontSize * lineHeight;
        const containerHeight = value.type === "arrow" ? Number(value.height) : Math.max(Number(value.height), Math.ceil(height) + 10);
        const containerWidth = value.type === "arrow" ? Number(value.width) : Math.max(Number(value.width), Math.ceil(width) + 10);
        return [
          { ...value, width: containerWidth, height: containerHeight, version: 1, isDeleted: false },
          { id: "__measured_label__", type: "text", containerId: value.id, x: Number(value.x) + (containerWidth - width) / 2, y: Number(value.y) + (containerHeight - height) / 2, text, originalText: raw, fontSize, fontFamily, lineHeight, width, height, autoResize: false, version: 1, isDeleted: false },
        ];
      }
      return [{ ...value, version: 1, isDeleted: false }];
    });

    // 1. Add short auto-resizing text and patch to a longer single-line label, multiline CJK + larger font, and fontFamily change.
    let current: BoardScene = { elements: [], appState: {} };
    current = patchBoardScene(current, [
      { op: "add", id: "single", type: "text", x: 40, y: 40, text: "Short", fontSize: 16, fontFamily: 5 },
      { op: "add", id: "cjk", type: "text", x: 40, y: 120, text: "第一行\n第二行", fontSize: 14, fontFamily: 5 },
      { op: "add", id: "wrapped", type: "text", x: 40, y: 260, width: 120, text: "固定宽度文本框", fontSize: 16, fontFamily: 5 },
      { op: "add", id: "card", type: "rectangle", x: 300, y: 40, width: 180, height: 100 },
    ], measuringCreate);
    // Attach a bound text element inside `card`.
    current.elements.push({ id: "bound", type: "text", containerId: "card", x: 340, y: 75, width: 80, height: 20, text: "旧标题", originalText: "旧标题", fontSize: 16, fontFamily: 5, lineHeight: 1.25, autoResize: false, version: 1 });

    const shortWidth = Number(current.elements[0].width);
    const smallCjkHeight = Number(current.elements[1].height);
    expect(current.elements[2].autoResize).toBe(false);
    expect(current.elements[2].width).toBe(120);

    const updated = patchBoardScene(current, [
      { op: "update", id: "single", changes: { text: "Much longer single-line label after patch" } },
      { op: "update", id: "cjk", changes: { text: "第一行完整架构说明\n第二行详细交互描述\n第三行验收与回归覆盖", fontSize: 18, fontFamily: 7 } },
      { op: "update", id: "wrapped", changes: { text: "这是一段明显超过一百二十像素宽度的固定折行文本内容" } },
      { op: "update", id: "bound", changes: { text: "这是一个绑定在卡片里的多字标题说明" } },
      // Fresh reference elements for exact bounds comparison.
      { op: "add", id: "ref_single", type: "text", x: 40, y: 400, text: "Much longer single-line label after patch", fontSize: 16, fontFamily: 5 },
      { op: "add", id: "ref_cjk", type: "text", x: 40, y: 460, text: "第一行完整架构说明\n第二行详细交互描述\n第三行验收与回归覆盖", fontSize: 18, fontFamily: 7 },
    ], measuringCreate);

    const byId = (id: string) => updated.elements.find(el => el.id === id)!;
    expect(Number(byId("single").width)).toBeGreaterThan(shortWidth);
    expect(byId("single").width).toBe(byId("ref_single").width);
    expect(byId("single").height).toBe(byId("ref_single").height);
    expect(byId("single").autoResize).toBe(true);

    expect(Number(byId("cjk").height)).toBeGreaterThan(smallCjkHeight * 1.5);
    expect(byId("cjk").width).toBe(byId("ref_cjk").width);
    expect(byId("cjk").height).toBe(byId("ref_cjk").height);
    expect(byId("cjk").lineHeight).toBe(1.35);
    expect(byId("cjk").autoResize).toBe(true);

    // Explicitly sized text keeps its 120px width and wraps internally.
    expect(byId("wrapped").autoResize).toBe(false);
    expect(byId("wrapped").width).toBe(120);
    expect(String(byId("wrapped").text)).toContain("\n");
    expect(byId("wrapped").originalText).toBe("这是一段明显超过一百二十像素宽度的固定折行文本内容");
    expect(Number(byId("wrapped").height)).toBeGreaterThan(40);

    // Container-bound text wraps within its container width and preserves containerId.
    expect(byId("bound").containerId).toBe("card");
    expect(String(byId("bound").text)).toContain("\n");
    expect(Number(byId("bound").width)).toBeLessThanOrEqual(170);

    // 2. Fixed width WITH explicit height still wraps on both add and update while preserving originalText.
    const fixedAdded = patchBoardScene({ elements: [], appState: {} }, [
      { op: "add", id: "fixed_h", type: "text", x: 10, y: 10, width: 130, height: 160, text: "这是一段在显式宽高下也必须按一百三十像素换行的长中文测试文本", fontSize: 16, fontFamily: 5 },
    ], measuringCreate);
    expect(fixedAdded.elements[0].autoResize).toBe(false);
    expect(fixedAdded.elements[0].width).toBe(130);
    expect(Number(fixedAdded.elements[0].height)).toBeGreaterThanOrEqual(160);
    expect(String(fixedAdded.elements[0].text)).toContain("\n");
    expect(fixedAdded.elements[0].originalText).toBe("这是一段在显式宽高下也必须按一百三十像素换行的长中文测试文本");

    const fixedUpdated = patchBoardScene(fixedAdded, [
      { op: "update", id: "fixed_h", changes: { text: "更新后变得更长的显式宽高文本依然必须按原固定宽度折行而不能退化成单行裁切", height: 180 } },
    ], measuringCreate);
    expect(fixedUpdated.elements[0].width).toBe(130);
    expect(Number(fixedUpdated.elements[0].height)).toBeGreaterThanOrEqual(180);
    expect(String(fixedUpdated.elements[0].text)).toContain("\n");
    expect(fixedUpdated.elements[0].originalText).toBe("更新后变得更长的显式宽高文本依然必须按原固定宽度折行而不能退化成单行裁切");

    // 3. Bound label expands its host shape when taller, arrow bound label wraps on arrow midpoint, and locked containers reject bound-label edits.
    const boundScene: BoardScene = {
      elements: [
        { id: "short_card", type: "rectangle", x: 100, y: 100, width: 150, height: 40, version: 1, boundElements: [{ id: "card_text", type: "text" }] },
        { id: "card_text", type: "text", containerId: "short_card", x: 140, y: 110, width: 70, height: 20, text: "旧标题", originalText: "旧标题", fontSize: 16, fontFamily: 5, lineHeight: 1.25, version: 1 },
        { id: "locked_card", type: "rectangle", x: 100, y: 260, width: 150, height: 40, locked: true, version: 1, boundElements: [{ id: "locked_text", type: "text" }] },
        { id: "locked_text", type: "text", containerId: "locked_card", x: 140, y: 270, width: 70, height: 20, text: "锁定卡片", originalText: "锁定卡片", fontSize: 16, fontFamily: 5, lineHeight: 1.25, version: 1 },
        { id: "conn", type: "arrow", x: 300, y: 120, width: 149, height: 0, points: [[0, 0], [149, 0]], version: 1, boundElements: [{ id: "conn_text", type: "text" }] },
        { id: "conn_text", type: "text", containerId: "conn", x: 350, y: 110, width: 48, height: 20, text: "短标", originalText: "短标", fontSize: 16, fontFamily: 5, lineHeight: 1.25, version: 1 },
      ],
      appState: {},
    };
    const boundNext = patchBoardScene(boundScene, [
      { op: "update", id: "card_text", changes: { text: "第一行\n第二行\n第三行\n第四行" } },
      { op: "update", id: "conn_text", changes: { text: "这是一条非常长的箭头绑定标签需要在箭头专属最大宽度内折行并保持居中" } },
    ], measuringCreate);
    const shortCard = boundNext.elements.find(el => el.id === "short_card")!;
    const cardText = boundNext.elements.find(el => el.id === "card_text")!;
    expect(Number(shortCard.height)).toBeGreaterThanOrEqual(Number(cardText.height) + 10);
    expect(Number(cardText.y)).toBeGreaterThanOrEqual(Number(shortCard.y));
    expect(Number(cardText.y) + Number(cardText.height)).toBeLessThanOrEqual(Number(shortCard.y) + Number(shortCard.height));

    const connText = boundNext.elements.find(el => el.id === "conn_text")!;
    expect(connText.containerId).toBe("conn");
    expect(String(connText.text)).toContain("\n");
    expect(Number(connText.width)).toBeLessThanOrEqual(16 * 11 + 1);
    expect(Number(connText.x) + Number(connText.width) / 2).toBeCloseTo(300 + 149 / 2, 1);

    expect(() => patchBoardScene(boundScene, [{ op: "update", id: "locked_text", changes: { text: "试图改锁定容器标签" } }], measuringCreate)).toThrow("whiteboard_element_locked");
    expect(() => patchBoardScene(boundScene, [{ op: "delete", id: "locked_text" }], measuringCreate)).toThrow("whiteboard_element_locked");

    // 4. Zero-width fixed text (protocol allows width >= 0) expands to fit the minimum glyph width on both add and update instead of saving 0px clipped text.
    const zeroAdded = patchBoardScene({ elements: [], appState: {} }, [
      { op: "add", id: "zero_add", type: "text", x: 10, y: 10, width: 0, text: "标", fontSize: 96, fontFamily: 5 },
      { op: "add", id: "zero_ref", type: "text", x: 200, y: 10, text: "标", fontSize: 96, fontFamily: 5 },
      { op: "add", id: "zero_upd", type: "text", x: 10, y: 180, text: "标", fontSize: 96, fontFamily: 5 },
    ], measuringCreate);
    const zAdd = zeroAdded.elements.find(el => el.id === "zero_add")!;
    const zRef = zeroAdded.elements.find(el => el.id === "zero_ref")!;
    expect(zAdd.autoResize).toBe(false);
    expect(Number(zAdd.width)).toBeGreaterThanOrEqual(Number(zRef.width) - 1);

    const zeroUpdated = patchBoardScene(zeroAdded, [
      { op: "update", id: "zero_upd", changes: { width: 0 } },
    ], measuringCreate);
    const zUpd = zeroUpdated.elements.find(el => el.id === "zero_upd")!;
    expect(zUpd.autoResize).toBe(false);
    expect(Number(zUpd.width)).toBeGreaterThanOrEqual(Number(zRef.width) - 1);
  });

  it("awaits prepareFonts before measuring and fails closed on font load failure or concurrent user draft", async () => {
    const requested: Array<{ fontFamily: number; fontSize: number; text: string }> = [];
    let shouldFail = true;
    const persist = vi.fn(async () => undefined);
    const shown: BoardDocument[] = [];
    const doc = {
      ...emptyBoard("board"),
      scene: {
        elements: [{ id: "t1", type: "text", x: 10, y: 10, width: 50, height: 25, text: "Hello", originalText: "Hello", fontSize: 32, fontFamily: 5, autoResize: true, version: 1 }],
        appState: {},
      },
    };
    const session = new BoardSession(doc, persist, {
      create,
      prepareFonts: async reqs => {
        requested.push(...reqs);
        if (shouldFail) throw new Error("whiteboard_font_load_failed");
      },
      apply: value => shown.push(structuredClone(value)),
      selection: () => [],
    });
    session.setWritable(true);

    const failed = await session.apply({ requestId: "font-fail", expectedRevision: 0, ops: [{ op: "update", id: "t1", changes: { fontFamily: 1 } }] });
    expect(failed).toMatchObject({ status: "not_executed", error: "whiteboard_font_load_failed", revision: 0, saved: true });
    expect(requested).toEqual([{ fontFamily: 1, fontSize: 32, text: "Hello" }]);
    expect(persist).not.toHaveBeenCalled();
    expect(shown).toHaveLength(0);

    // Concurrent user edit arriving while fonts are loading returns revision conflict without overwriting the draft.
    shouldFail = false;
    let releaseFont!: () => void;
    const fontGate = new Promise<void>(resolve => { releaseFont = resolve; });
    const session2 = new BoardSession(doc, persist, {
      create,
      prepareFonts: () => fontGate,
      apply: value => shown.push(structuredClone(value)),
      selection: () => [],
    });
    session2.setWritable(true);
    const pending = session2.apply({ requestId: "font-race", expectedRevision: 0, ops: [{ op: "update", id: "t1", changes: { fontFamily: 1 } }] });
    await vi.waitFor(() => expect(session2.document.revision).toBe(0));
    const userDraft = structuredClone(doc.scene);
    userDraft.elements[0].x = 222;
    session2.local(userDraft, {});
    releaseFont();
    expect(await pending).toMatchObject({ status: "conflict", error: "whiteboard_revision_conflict" });
    expect(shown).toHaveLength(0);
  });
});
