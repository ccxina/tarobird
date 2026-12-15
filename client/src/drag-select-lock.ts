/** While a pane or a queued message is dragged, text cannot be selected anywhere (a captured drag may
 * cross the sidebar). The mark is on the root element, set by the drag itself. A `body:has(…) *` rule
 * did the same job, but with it every DOM change anywhere restyled the whole page, drag or no drag. */
export function dragSelectLock(owner: "adhd" | "queue" | "folder", on: boolean): void {
  const root = document.documentElement;
  const key = owner === "adhd" ? "dragLockAdhd" : owner === "queue" ? "dragLockQueue" : "dragLockFolder";
  if (on) root.dataset[key] = "true"; else delete root.dataset[key];
}
