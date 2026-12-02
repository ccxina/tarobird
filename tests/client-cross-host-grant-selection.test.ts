import { describe, expect, it } from "vitest";
import {
  applyCrossHostGrantPageSelection,
  CROSS_HOST_GRANT_PAGE_LIMIT,
  summarizeCrossHostGrantPage,
  type PageRecipientCandidate,
} from "../client/src/cross-host-grant-selection.js";

const row = (
  id: string,
  opts: Partial<Omit<PageRecipientCandidate, "id">> = {},
): PageRecipientCandidate => ({
  id,
  selectable: opts.selectable ?? true,
  existing: opts.existing ?? false,
  checked: opts.checked ?? opts.existing ?? false,
});

describe("cross-host grant page selection", () => {
  it("summarizes empty, unselected, partial, full, and disabled-row pages accurately", () => {
    expect(summarizeCrossHostGrantPage([])).toEqual({
      eligibleIds: [],
      selectedEligibleCount: 0,
      allSelected: false,
      partial: false,
    });

    expect(summarizeCrossHostGrantPage([row("a"), row("b")])).toEqual({
      eligibleIds: ["a", "b"],
      selectedEligibleCount: 0,
      allSelected: false,
      partial: false,
    });

    expect(summarizeCrossHostGrantPage([row("a", { existing: true }), row("b"), row("c", { selectable: false })])).toEqual({
      eligibleIds: ["a", "b"],
      selectedEligibleCount: 1,
      allSelected: false,
      partial: true,
    });

    expect(summarizeCrossHostGrantPage([
      row("a", { existing: true }),
      row("b", { checked: true }),
      row("c", { selectable: false, checked: false }),
    ])).toEqual({
      eligibleIds: ["a", "b"],
      selectedEligibleCount: 2,
      allSelected: true,
      partial: false,
    });

    expect(summarizeCrossHostGrantPage([
      row("a", { selectable: false }),
      row("b", { selectable: false }),
    ])).toEqual({
      eligibleIds: [],
      selectedEligibleCount: 0,
      allSelected: false,
      partial: false,
    });
  });

  it("updates draft edits only for eligible rows on the current page and preserves edits outside the page", () => {
    const page = [
      row("alpha", { existing: true, checked: true }),
      row("beta", { existing: false, checked: false }),
      row("gamma", { existing: false, checked: false }),
      row("disabled_row", { selectable: false, existing: false, checked: false }),
    ];

    const selected = applyCrossHostGrantPageSelection(
      { outside_filter: true },
      page,
      true,
    );
    expect(selected).toEqual({
      outside_filter: true,
      beta: true,
      gamma: true,
    });

    const deselected = applyCrossHostGrantPageSelection(selected, page, false);
    expect(deselected).toEqual({
      outside_filter: true,
      alpha: false,
    });

    // Re-selecting clears alpha's draft revoke cleanly while preserving outside_filter.
    const reselected = applyCrossHostGrantPageSelection(deselected, page, true);
    expect(reselected).toEqual({
      outside_filter: true,
      beta: true,
      gamma: true,
    });

    // When all page rows are newly selected with no outside edits, deselecting clears dirty state completely.
    const freshPage = [row("beta"), row("gamma")];
    const allFresh = applyCrossHostGrantPageSelection({}, freshPage, true);
    expect(allFresh).toEqual({ beta: true, gamma: true });
    expect(applyCrossHostGrantPageSelection(allFresh, freshPage, false)).toEqual({});
  });

  it("enforces the 100-row page limit and leaves recipients beyond row 100 untouched", () => {
    const candidates = Array.from({ length: 105 }, (_, index) => {
      const id = `bot_${String(index + 1).padStart(3, "0")}`;
      const existing = id === "bot_103";
      return row(id, { existing, checked: existing });
    });

    const before = summarizeCrossHostGrantPage(candidates);
    expect(before.eligibleIds).toHaveLength(CROSS_HOST_GRANT_PAGE_LIMIT);
    expect(before.selectedEligibleCount).toBe(0);
    expect(before.allSelected).toBe(false);
    expect(before.partial).toBe(false);

    const edits = applyCrossHostGrantPageSelection({}, candidates, true);
    expect(Object.keys(edits)).toHaveLength(100);
    expect(edits.bot_001).toBe(true);
    expect(edits.bot_100).toBe(true);
    expect(edits.bot_101).toBeUndefined();
    expect(edits.bot_103).toBeUndefined();
    expect(edits.bot_105).toBeUndefined();

    const afterCandidates = candidates.map((item) => ({
      ...item,
      checked: edits[item.id] ?? item.existing,
    }));
    const after = summarizeCrossHostGrantPage(afterCandidates);
    expect(after.selectedEligibleCount).toBe(100);
    expect(after.allSelected).toBe(true);
    expect(after.partial).toBe(false);
  });
});
