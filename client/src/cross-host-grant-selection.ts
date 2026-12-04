export const CROSS_HOST_GRANT_PAGE_LIMIT = 100;

export type PageRecipientCandidate = {
  id: string;
  selectable: boolean;
  existing: boolean;
  checked: boolean;
};

export type PageSelectionSummary = {
  eligibleIds: string[];
  selectedEligibleCount: number;
  allSelected: boolean;
  partial: boolean;
};

/** Summarize the selectable state of the currently displayed page (at most 100
 * rows of the filtered recipient list). Disabled rows, rows outside the current
 * search, rows beyond the 100-row display limit, and revoke-only records are
 * excluded from page selection. */
export function summarizeCrossHostGrantPage(
  rows: readonly PageRecipientCandidate[],
): PageSelectionSummary {
  const page = rows.slice(0, CROSS_HOST_GRANT_PAGE_LIMIT);
  const eligibleIds: string[] = [];
  let selectedEligibleCount = 0;
  for (const row of page) {
    if (!row.selectable) continue;
    eligibleIds.push(row.id);
    if (row.checked) selectedEligibleCount++;
  }
  const allSelected = eligibleIds.length > 0 && selectedEligibleCount === eligibleIds.length;
  const partial = selectedEligibleCount > 0 && selectedEligibleCount < eligibleIds.length;
  return { eligibleIds, selectedEligibleCount, allSelected, partial };
}

/** Apply a draft-only select/deselect action to eligible rows on the current
 * page. Preserves edits and selections outside this page (hidden by search,
 * beyond the 100-row limit, or disabled) and clears entries matching the
 * receiving Host's current snapshot so dirty state stays exact. */
export function applyCrossHostGrantPageSelection(
  currentEdits: Readonly<Record<string, boolean>>,
  rows: readonly PageRecipientCandidate[],
  select: boolean,
): Record<string, boolean> {
  const page = rows.slice(0, CROSS_HOST_GRANT_PAGE_LIMIT);
  const next: Record<string, boolean> = { ...currentEdits };
  for (const row of page) {
    if (!row.selectable) continue;
    if (select === row.existing) delete next[row.id];
    else next[row.id] = select;
  }
  return next;
}
