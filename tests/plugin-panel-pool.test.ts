import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PANEL_IDLE_MS, PANEL_LIMIT, PanelSlot, PluginPanelPool } from "../client/src/plugin-panel-pool.js";

describe("desktop plugin panel lifecycle", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  function background(pool: PluginPanelPool) {
    const slot = new PanelSlot();
    pool.show(slot, true);
    pool.show(slot, false);
    return slot;
  }

  it("restarts idle time on return and accepts an empty acknowledged state", () => {
    const pool = new PluginPanelPool();
    const a = background(pool);
    pool.offer(a, "first");
    vi.advanceTimersByTime(PANEL_IDLE_MS - 1);
    expect(a.live).toBe(true);
    pool.show(a, true);
    pool.offer(a, "late");
    pool.show(a, false);
    pool.offer(a, "");
    vi.advanceTimersByTime(PANEL_IDLE_MS - 1);
    expect(a.live).toBe(true);
    vi.advanceTimersByTime(1);
    expect(a.live).toBe(false);
    expect(a.restore).toBe("");
    pool.show(a, true);
    expect(a.live).toBe(true);
    expect(a.restore).toBe("");
    pool.remove(a);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("evicts the oldest restorable guest only, keeping each checkpoint with its tab", () => {
    const pool = new PluginPanelPool();
    const slots = Array.from({ length: PANEL_LIMIT }, (_, i) => {
      vi.advanceTimersByTime(1);
      const slot = background(pool);
      if (i > 0) pool.offer(slot, "tab" + i);
      return slot;
    });
    const b = new PanelSlot();
    pool.show(b, true);
    expect(b.live).toBe(true);
    expect(slots.filter(x => !x.live)).toEqual([slots[1]]);
    expect(slots[1]!.restore).toBe("tab1");
    pool.show(b, false);
    pool.show(slots[1]!, true);
    expect(slots[1]!.live).toBe(true);
    expect(slots[2]!.restore).toBe("tab2");
    expect(slots[0]!.live).toBe(true);
  });

  it("waits for a real close or late checkpoint instead of dropping unacknowledged work", () => {
    const pool = new PluginPanelPool();
    const list = Array.from({ length: PANEL_LIMIT }, () => background(pool));
    pool.offer(list[0]!, "x".repeat(65537));
    pool.offer(list[1]!, { bad: true });
    const next = new PanelSlot();
    pool.show(next, true);
    vi.advanceTimersByTime(PANEL_IDLE_MS * 3);
    expect(next.live).toBe(false);
    expect(pool.background()).toEqual(list);
    const first = list[0]!;
    first.close = vi.fn(() => pool.remove(first));
    pool.show(first, true);
    pool.closeHidden(first);
    expect(first.close).not.toHaveBeenCalled();
    pool.show(first, false);
    pool.closeHidden(first);
    expect(first.close).toHaveBeenCalledOnce();
    expect(next.live).toBe(true);
    pool.offer(first, "stale");
    expect(first.checkpoint).toBeUndefined();
    const pending = new PanelSlot();
    pool.show(pending, true);
    expect(pending.live).toBe(false);
    pool.offer(list[2]!, "safe");
    expect(pending.live).toBe(true);
  });

  it("on memory pressure only releases hidden guests that opted in and stops polling", async () => {
    const probe = vi.fn(async () => true);
    const pool = new PluginPanelPool(probe);
    const live = background(pool), idle = background(pool), protectedTab = background(pool);
    pool.offer(live, "live");
    pool.offer(idle, "idle");
    pool.show(live, true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([live.live, idle.live, protectedTab.live]).toEqual([true, false, true]);
    expect(idle.restore).toBe("idle");
    expect(live.restore).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
