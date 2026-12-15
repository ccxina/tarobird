import { describe, expect, it } from "vitest";
import { settleSentDraft } from "../src/conversation-drafts.js";
import type { ConversationDraft } from "../src/storage.js";
import { workbenchDraftFilesMatch, workbenchDraftStatus, workbenchDraftTarget, type WorkbenchDraft } from "../src/workbench-draft.js";
import { workbenchErrorText } from "../src/workbench-error.js";

function file(bytes: number, type = "image/png", name = "image.png"): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

function whiteboardDraft(
  sizes: Array<{ size: number; type?: string; name?: string }> = [
    { size: 120, type: "image/png", name: "original.png" },
    { size: 240, type: "image/png", name: "annotation-preview.png" },
  ],
  overrides: { deviceId?: string; boardId?: string; tabId?: string } = {},
): WorkbenchDraft {
  const boardId = overrides.boardId ?? "board-1";
  const tabId = overrides.tabId ?? boardId;
  return {
    context: {
      kind: "whiteboard",
      target: { deviceId: overrides.deviceId ?? "device-a", windowId: "win-1", tabId },
      revision: 1,
      imageEdit: {
        requestId: "req-1",
        boardId,
        baseRevision: 1,
        originalElementId: "img-1",
        attachmentIds: [],
      },
    },
    files: sizes.map((entry, index) => ({
      sha256: String(index + 1).repeat(64).slice(0, 64),
      name: entry.name ?? `file-${index}.png`,
      type: entry.type ?? "image/png",
      size: entry.size,
    })),
  };
}

function designDraft(tabId = "design-1", deviceId = "device-a"): WorkbenchDraft {
  return {
    context: {
      kind: "design",
      target: { deviceId, windowId: "win-1", tabId },
      revision: 2,
    },
    files: [],
    designComments: ["thread-1"],
  };
}

describe("workbenchDraftFilesMatch", () => {
  it("always returns true for design drafts regardless of attached files", () => {
    const draft = designDraft();
    expect(workbenchDraftFilesMatch(draft, [])).toBe(true);
    expect(workbenchDraftFilesMatch(draft, [file(50, "text/plain", "note.txt")])).toBe(true);
  });

  it("matches exact, reordered, and extra files by (size, type)", () => {
    const draft = whiteboardDraft([
      { size: 120, type: "image/png" },
      { size: 240, type: "image/png" },
      { size: 80, type: "image/jpeg" },
    ]);
    const original = file(120, "image/png", "a.png");
    const preview = file(240, "image/png", "b.png");
    const ref = file(80, "image/jpeg", "c.jpg");
    const extra = file(30, "text/plain", "extra.txt");

    expect(workbenchDraftFilesMatch(draft, [original, preview, ref])).toBe(true);
    expect(workbenchDraftFilesMatch(draft, [ref, extra, preview, original])).toBe(true);
  });

  it("returns false when any bound file is removed or replaced with a different size/type", () => {
    const draft = whiteboardDraft([
      { size: 120, type: "image/png" },
      { size: 240, type: "image/png" },
    ]);
    expect(workbenchDraftFilesMatch(draft, [])).toBe(false);
    expect(workbenchDraftFilesMatch(draft, [file(120, "image/png")])).toBe(false);
    expect(workbenchDraftFilesMatch(draft, [file(121, "image/png"), file(240, "image/png")])).toBe(false);
    expect(workbenchDraftFilesMatch(draft, [file(120, "image/jpeg"), file(240, "image/png")])).toBe(false);
  });

  it("enforces 1-to-1 multiset matching when duplicate (size, type) entries exist", () => {
    const draft = whiteboardDraft([
      { size: 100, type: "image/png" },
      { size: 100, type: "image/png" },
    ]);
    expect(workbenchDraftFilesMatch(draft, [file(100, "image/png")])).toBe(false);
    expect(workbenchDraftFilesMatch(draft, [file(100, "image/png"), file(100, "image/png")])).toBe(true);
  });
});

describe("workbenchDraftStatus", () => {
  it("reports foreign-device regardless of workbench state", () => {
    const board = whiteboardDraft(undefined, { deviceId: "other-device" });
    expect(workbenchDraftStatus(board, "device-a", "conv-1", undefined)).toBe("foreign-device");
    expect(workbenchDraftStatus(board, "device-a", "conv-1", {
      visible: true,
      ready: true,
      tabs: [{ id: "board-1", kind: "whiteboard" }],
      closed: [],
    })).toBe("foreign-device");
  });

  it("reports panel-closed before workbench layout is loaded or for another conversation", () => {
    const board = whiteboardDraft();
    expect(workbenchDraftStatus(board, "device-a", "conv-1", undefined)).toBe("panel-closed");
    expect(workbenchDraftStatus(board, "device-a", "conv-1", {
      visible: false,
      ready: false,
      tabs: [],
      closed: [],
    })).toBe("panel-closed");
    expect(workbenchDraftStatus(board, "device-a", "conv-1", {
      visible: true,
      ready: true,
      conversationId: "conv-other",
      tabs: [],
      closed: [],
    })).toBe("panel-closed");
  });

  it("distinguishes ready, panel-closed, tab-closed, and missing for whiteboards and designs", () => {
    const board = whiteboardDraft();
    const design = designDraft("design-9");

    expect(workbenchDraftTarget(board)).toEqual({ kind: "whiteboard", id: "board-1" });
    expect(workbenchDraftTarget(design)).toEqual({ kind: "design", id: "design-9" });

    expect(workbenchDraftStatus(board, "device-a", "conv-1", {
      visible: true,
      ready: true,
      tabs: [{ id: "board-other", kind: "whiteboard" }, { id: "board-1", kind: "whiteboard" }],
      closed: [],
    })).toBe("ready");

    expect(workbenchDraftStatus(board, "device-a", "conv-1", {
      visible: false,
      ready: true,
      tabs: [{ id: "board-1", kind: "whiteboard" }],
      closed: [],
    })).toBe("panel-closed");

    expect(workbenchDraftStatus(board, "device-a", "conv-1", {
      visible: true,
      ready: true,
      tabs: [{ id: "board-other", kind: "whiteboard" }],
      closed: [{ id: "board-1", kind: "whiteboard" }],
    })).toBe("tab-closed");

    expect(workbenchDraftStatus(board, "device-a", "conv-1", {
      visible: true,
      ready: true,
      tabs: [{ id: "board-other", kind: "whiteboard" }],
      closed: [],
    })).toBe("missing");

    // Wrong tab kind must not satisfy target matching.
    expect(workbenchDraftStatus(design, "device-a", "conv-1", {
      visible: true,
      ready: true,
      tabs: [{ id: "design-9", kind: "whiteboard" }],
      closed: [],
    })).toBe("missing");

    expect(workbenchDraftStatus(design, "device-a", "conv-1", {
      visible: true,
      ready: true,
      tabs: [{ id: "design-9", kind: "design" }],
      closed: [],
    })).toBe("ready");

    expect(workbenchDraftStatus(design, "device-a", "conv-1", {
      visible: true,
      ready: true,
      tabs: [],
      closed: [{ id: "design-9", kind: "design" }],
    })).toBe("tab-closed");
  });
});

describe("settleSentDraft workbench cleanup", () => {
  it("clears the consumed workbench draft even if another file was appended in flight", () => {
    const f1 = file(120, "image/png", "original.png");
    const f2 = file(240, "image/png", "preview.png");
    const f3 = file(50, "text/plain", "extra.txt");
    const wb = whiteboardDraft();
    const sent: ConversationDraft = { files: [f1, f2], previewStyle: "card", workbench: wb };
    const current: ConversationDraft = { files: [f1, f2, f3], previewStyle: "card", workbench: wb };
    const settled = settleSentDraft(current, sent, true);
    expect(settled.workbench).toBeUndefined();
    expect(settled.files).toEqual([f1, f2, f3]);
  });
});

describe("workbenchErrorText whiteboard image limits", () => {
  it("translates whiteboard image error codes instead of exposing raw codes", () => {
    for (const code of [
      "whiteboard_image_limit",
      "whiteboard_image_dimensions",
      "whiteboard_storage_limit",
      "whiteboard_unsupported_image",
      "whiteboard_invalid_image",
    ]) {
      const text = workbenchErrorText(code);
      expect(text).not.toContain(code);
      expect(text.length).toBeGreaterThan(0);
    }
  });
});
