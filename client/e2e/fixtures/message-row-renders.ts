import type { Page } from "@playwright/test";

type Sample = { commits: number; mounted: string[]; rendered: Record<string, number> };
type InstrumentedWindow = Window & { startRowSample(ids: string[]): void; finishRowSample(): Sample };

export async function recordMessageRowRenders(page: Page) {
  await page.addInitScript(() => {
    type Fiber = {
      child: Fiber | null; sibling: Fiber | null; flags: number;
      memoizedProps?: { rowKey?: string; message?: { id?: string } };
    };
    type Root = { current: Fiber };
    let latest: Root | undefined;
    let tracked: Map<string, Fiber> | undefined;
    let sample: Sample;
    const rows = (root: Fiber, ids: ReadonlySet<string>): Map<string, Fiber> => {
      const found = new Map<string, Fiber>(), stack = [root];
      while (stack.length) {
        const fiber = stack.pop()!;
        const props = fiber.memoizedProps;
        const id = props?.message?.id;
        if (props?.rowKey && id && ids.has(id)) found.set(id, fiber);
        if (fiber.sibling) stack.push(fiber.sibling);
        if (fiber.child) stack.push(fiber.child);
      }
      return found;
    };
    const target = window as InstrumentedWindow;
    const hook = {
      supportsFiber: true,
      inject: () => 1,
      onCommitFiberRoot: (_id: number, root: Root) => {
        latest = root;
        if (!tracked) return;
        sample.commits++;
        const next = rows(root.current, new Set(sample.mounted));
        for (const [id, fiber] of next) {
          // The React DevTools PerformedWork flag marks component renders.
          // An existing fiber reused wholesale may still carry its old flag.
          if (fiber !== tracked.get(id) && (fiber.flags & 1)) sample.rendered[id] = (sample.rendered[id] ?? 0) + 1;
        }
        tracked = next;
      },
    };
    Object.defineProperty(window, "__REACT_DEVTOOLS_GLOBAL_HOOK__", { value: hook });
    target.startRowSample = ids => {
      if (!latest) throw new Error("React did not commit a root");
      tracked = rows(latest.current, new Set(ids));
      sample = { commits: 0, mounted: [...tracked.keys()].sort(), rendered: {} };
    };
    target.finishRowSample = () => { tracked = undefined; return sample; };
  });
  return {
    start: (ids: string[]) => page.evaluate(ids => (window as InstrumentedWindow).startRowSample(ids), ids),
    finish: () => page.evaluate(() => (window as InstrumentedWindow).finishRowSample()),
  };
}
