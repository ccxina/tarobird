import { afterEach, describe, expect, it, vi } from "vitest";
import {
  movePhonePointers,
  phoneGraphBounds,
  phoneOverview,
  phoneOverviewNodeAt,
  phoneOverviewWithDock,
  phoneScreenView,
  phoneViewportMemoryKey,
  phoneWorldView,
  readPhoneViewport,
  reframePhoneWorldView,
  rememberPhoneViewport,
} from "../client/src/teamwork/phone-viewport.js";

const nodes = new Map([
  ["first", { x: -119, y: 0, width: 238, height: 90 }],
  ["waiting", { x: -188, y: 350, width: 174, height: 120 }],
  ["other-branch", { x: 14, y: 350, width: 174, height: 90 }],
  ["last", { x: -119, y: 8000, width: 238, height: 90 }],
]);

describe("phone canvas viewport", () => {
  it("fits long flows below four percent and hits a tiny node without needing the exact rectangle", () => {
    const size = { width: 320, height: 250 };
    const bounds = phoneGraphBounds(nodes)!;
    const overview = phoneOverview(size, bounds);
    expect(overview.zoom).toBeLessThan(0.04);
    expect(overview.x + bounds.x * overview.zoom).toBeGreaterThanOrEqual(14);
    expect(overview.x + (bounds.x + bounds.width) * overview.zoom).toBeLessThanOrEqual(size.width - 14);
    expect(overview.y + bounds.y * overview.zoom).toBeCloseTo(14);
    expect(overview.y + (bounds.y + bounds.height) * overview.zoom).toBeCloseTo(size.height - 14);
    expect(phoneOverviewNodeAt(nodes, overview, { x: overview.x - 4, y: overview.y + 410 * overview.zoom + 3 }))
      .toBe("waiting");
    expect(phoneOverviewNodeAt(nodes, overview, { x: 0, y: size.height / 2 })).toBeUndefined();
  });

  it("keeps a broad last branch above the floating controls without shrinking narrow long flows", () => {
    const size = { width: 320, height: 510 };
    const broad = { x: -160, y: 40, width: 320, height: 540 };
    const safe = phoneOverviewWithDock(size, broad);
    expect(safe.y + (broad.y + broad.height) * safe.zoom).toBeLessThan(size.height - 52);
    const long = phoneGraphBounds(nodes)!;
    expect(phoneOverviewWithDock(size, long)).toEqual(phoneOverview(size, long));
  });

  it("returns to the same graph point after overview, rotation and keyboard resizing", () => {
    const bounds = phoneGraphBounds(nodes)!;
    const portrait = { width: 390, height: 510 };
    const landscape = { width: 690, height: 190 };
    const keyboard = { width: 690, height: 72 };
    const initial = phoneScreenView({ x: -36, y: 428, zoom: 1.25 }, portrait, bounds);
    const remembered = phoneWorldView(initial, portrait);
    expect(phoneScreenView(remembered, portrait, bounds)).toEqual(initial);
    const rotated = phoneScreenView(remembered, landscape, bounds);
    expect(phoneWorldView(rotated, landscape)).toEqual(remembered);
    const resized = phoneScreenView(remembered, keyboard, bounds);
    expect(phoneWorldView(resized, keyboard)).toEqual(remembered);
  });

  it("preserves the view relative to the current node as earlier nodes grow", () => {
    const measured = new Map(nodes);
    const waiting = measured.get("waiting")!;
    measured.set("waiting", { ...waiting, x: waiting.x + 10, y: waiting.y + 44 });
    expect(reframePhoneWorldView({ x: -90, y: 409, zoom: 1 }, nodes, measured))
      .toEqual({ x: -80, y: 453, zoom: 1 });
  });

  it("retains the pinch midpoint as one finger moves, then pans from the remaining finger", () => {
    const origin = { x: 12, y: 24 };
    const start = { x: 20, y: 30, zoom: 1 };
    const gesture = { points: new Map([[1, { x: 100, y: 200 }]]), moved: false };
    expect(movePhonePointers(gesture, 1, { x: 103, y: 203 }, start, 0.02, origin)).toBeUndefined();
    expect(gesture.moved).toBe(false);
    const panned = movePhonePointers(gesture, 1, { x: 107, y: 200 }, start, 0.02, origin)!;
    expect(panned).toEqual({ x: 27, y: 30, zoom: 1 });

    gesture.points.set(2, { x: 207, y: 200 });
    const pinched = movePhonePointers(gesture, 2, { x: 257, y: 200 }, panned, 0.02, origin)!;
    const originalMidpointWorld = { x: 157 - origin.x - panned.x, y: 200 - origin.y - panned.y };
    expect(pinched.zoom).toBe(1.5);
    expect(pinched.x + originalMidpointWorld.x * pinched.zoom).toBe(182 - origin.x);
    expect(pinched.y + originalMidpointWorld.y * pinched.zoom).toBe(200 - origin.y);

    gesture.points.delete(2);
    const resumed = movePhonePointers(gesture, 1, { x: 115, y: 204 }, pinched, 0.02, origin);
    expect(resumed).toEqual({ x: pinched.x + 8, y: pinched.y + 4, zoom: 1.5 });
  });

  it("avoids a scale jump when two fingers start nearly on top of each other", () => {
    const origin = { x: 0, y: 0 };
    const gesture = { points: new Map([[1, { x: 100, y: 100 }], [2, { x: 101, y: 100 }]]), moved: true };
    const result = movePhonePointers(gesture, 2, { x: 108, y: 100 }, { x: 0, y: 0, zoom: 1 }, 0.02, origin);
    expect(result).toEqual({ x: 3.5, y: 0, zoom: 1 });
  });
});

describe("phone canvas view memory", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("retains the latest 40 scope/workflow views and stores only a digest and three numbers", async () => {
    let stored = "[]";
    vi.stubGlobal("localStorage", {
      getItem: () => stored,
      setItem: (_name: string, value: string) => { stored = value; },
    });

    const keys = await Promise.all(Array.from({ length: 41 }, (_, i) => phoneViewportMemoryKey("synthetic-workflow-" + i)));
    for (const [i, key] of keys.entries()) rememberPhoneViewport(key, { x: i, y: 2, zoom: 0.75 });

    expect(stored.includes("synthetic-workflow")).toBe(false);
    expect(JSON.parse(stored)).toHaveLength(40);
    expect(readPhoneViewport(keys[0])).toBeUndefined();
    expect(readPhoneViewport(keys[1])).toEqual({ x: 1, y: 2, zoom: 0.75 });
    expect(readPhoneViewport(keys[40])).toEqual({ x: 40, y: 2, zoom: 0.75 });

    rememberPhoneViewport(keys[1], { x: 12, y: 8, zoom: 1.5 });
    expect(JSON.parse(stored)).toHaveLength(40);
    expect(readPhoneViewport(keys[1])).toEqual({ x: 12, y: 8, zoom: 1.5 });
  });

  it("keeps raw scope keys in memory when the WebView cannot hash them", async () => {
    vi.stubGlobal("crypto", undefined);
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { setItem });
    const key = await phoneViewportMemoryKey("synthetic-no-crypto");
    rememberPhoneViewport(key, { x: 17, y: 18, zoom: 1 });
    expect(readPhoneViewport(key)).toEqual({ x: 17, y: 18, zoom: 1 });
    expect(setItem).not.toHaveBeenCalled();
  });
});
