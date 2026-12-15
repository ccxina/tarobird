import { describe, expect, it } from "vitest";
import {
  SCREEN_TOUCH_DOUBLE_TAP_DRAG_MS,
  SCREEN_TOUCH_DOUBLE_TAP_DRAG_RADIUS,
  SCREEN_TOUCH_HOLD_MS,
  SCREEN_TOUCH_SLOP,
  ScreenTouch,
  type ScreenTransform,
} from "../src/screen-touch.js";
import type { ScreenInputEvent } from "../../src/client-protocol/remote-screen.js";

function fixture(control = true) {
  const events: ScreenInputEvent[] = [];
  const transforms: ScreenTransform[] = [];
  // 400x400 viewport showing an 800x400 (2:1) image -> 400x200 image centred vertically (y in [100, 300]).
  const touch = new ScreenTouch(
    { width: 400, height: 400, imageWidth: 800, imageHeight: 400 },
    event => events.push(event),
    transform => transforms.push(transform),
  );
  touch.setControl(control);
  return { touch, events, transforms };
}

const buttons = (events: ScreenInputEvent[]) =>
  events.filter((event): event is Extract<ScreenInputEvent, { kind: "button" }> => event.kind === "button");

const tap = (touch: ScreenTouch, at: number, x = 100, y = 200, duration = 40) => {
  touch.down(1, { x, y }, at);
  touch.up(1, at + duration);
};

describe("ScreenTouch", () => {
  it("moves the remote pointer without pressing any mouse button on default one-finger drag", () => {
    const f = fixture();
    f.touch.down(1, { x: 100, y: 200 }, 0);
    f.touch.move(1, { x: 100 + SCREEN_TOUCH_SLOP, y: 200 });
    expect(f.events).toEqual([]);

    f.touch.move(1, { x: 140, y: 200 });
    f.touch.move(1, { x: 200, y: 250 });
    f.touch.move(1, { x: 200, y: 40 }); // slides out into top letterbox -> clamps to y=0
    f.touch.up(1, 120);

    expect(buttons(f.events)).toEqual([]);
    expect(f.events).toEqual([
      { kind: "move", x: 0.35, y: 0.5 },
      { kind: "move", x: 0.5, y: 0.75 },
      { kind: "move", x: 0.5, y: 0 },
    ]);
  });

  it("ignores one-finger moves starting in the letterbox margin", () => {
    const f = fixture();
    f.touch.down(1, { x: 100, y: 20 }, 0);
    f.touch.move(1, { x: 140, y: 200 });
    f.touch.up(1, 80);
    expect(f.events).toEqual([]);
  });

  it("keeps tap left-click, multi-tap counts, and stationary long-press right-click", () => {
    const f = fixture();
    tap(f.touch, 0, 100, 200);
    expect(f.events).toEqual([
      { kind: "button", x: 0.25, y: 0.5, button: 0, down: true, clicks: 1 },
      { kind: "button", x: 0.25, y: 0.5, button: 0, down: false, clicks: 1 },
    ]);

    // Normal double-tap and triple-tap do not misfire drag.
    tap(f.touch, 150, 102, 200);
    tap(f.touch, 300, 104, 200);
    expect(buttons(f.events).map(event => [event.button, event.down, event.clicks])).toEqual([
      [0, true, 1], [0, false, 1],
      [0, true, 2], [0, false, 2],
      [0, true, 3], [0, false, 3],
    ]);

    // Fast taps slightly farther apart (within drag radius, outside 4px click radius) still just click.
    f.events.length = 0;
    tap(f.touch, 1000, 100, 200);
    tap(f.touch, 1120, 116, 200);
    expect(buttons(f.events).map(event => [event.button, event.down, event.clicks])).toEqual([
      [0, true, 1], [0, false, 1],
      [0, true, 1], [0, false, 1],
    ]);

    // Standalone long-press sends right click only.
    f.events.length = 0;
    f.touch.down(1, { x: 200, y: 200 }, 2000);
    f.touch.hold(2000 + SCREEN_TOUCH_HOLD_MS - 1);
    expect(f.events).toEqual([]);
    f.touch.hold(2000 + SCREEN_TOUCH_HOLD_MS);
    f.touch.up(1, 2700);
    expect(f.events).toEqual([
      { kind: "button", x: 0.5, y: 0.5, button: 2, down: true, clicks: 1 },
      { kind: "button", x: 0.5, y: 0.5, button: 2, down: false, clicks: 1 },
    ]);

    // A tap followed by a pause beyond the double-tap-drag window and a hold still right-clicks.
    f.events.length = 0;
    tap(f.touch, 3000, 200, 200, 40);
    f.touch.down(1, { x: 200, y: 200 }, 3040 + SCREEN_TOUCH_DOUBLE_TAP_DRAG_MS + 1);
    f.touch.hold(3040 + SCREEN_TOUCH_DOUBLE_TAP_DRAG_MS + 1 + SCREEN_TOUCH_HOLD_MS);
    f.touch.up(1, 4200);
    expect(buttons(f.events).slice(-2).map(event => [event.button, event.down, event.clicks])).toEqual([
      [2, true, 1],
      [2, false, 1],
    ]);
  });

  it("supports trackpad-style double-tap-and-hold-then-move left-button drag", () => {
    const f = fixture();
    tap(f.touch, 0, 100, 200, 40);
    f.events.length = 0;

    // Touch down again within the 320ms window and 24px radius, then move past slop.
    f.touch.down(1, { x: 112, y: 200 }, 40 + SCREEN_TOUCH_DOUBLE_TAP_DRAG_MS);
    f.touch.move(1, { x: 160, y: 200 });
    f.touch.move(1, { x: 200, y: 240 });
    f.touch.up(1, 600);

    expect(f.events).toEqual([
      { kind: "button", x: 0.28, y: 0.5, button: 0, down: true, clicks: 1 },
      { kind: "move", x: 0.4, y: 0.5 },
      { kind: "move", x: 0.5, y: 0.7 },
      { kind: "button", x: 0.5, y: 0.7, button: 0, down: false, clicks: 1 },
    ]);

    // Immediately sliding again without a fresh tap moves the pointer without holding left button.
    f.events.length = 0;
    f.touch.down(1, { x: 200, y: 240 }, 650);
    f.touch.move(1, { x: 240, y: 240 });
    f.touch.up(1, 700);
    expect(buttons(f.events)).toEqual([]);
    expect(f.events).toEqual([{ kind: "move", x: 0.6, y: 0.7 }]);
  });

  it("engages left-button drag when double-tap-and-hold pauses past hold threshold before moving", () => {
    const f = fixture();
    tap(f.touch, 0, 100, 200, 40);
    f.events.length = 0;

    f.touch.down(1, { x: 100, y: 200 }, 160);
    f.touch.hold(160 + SCREEN_TOUCH_HOLD_MS);
    expect(f.events).toEqual([
      { kind: "button", x: 0.25, y: 0.5, button: 0, down: true, clicks: 1 },
    ]);

    f.touch.move(1, { x: 180, y: 220 });
    f.touch.up(1, 900);
    expect(f.events).toEqual([
      { kind: "button", x: 0.25, y: 0.5, button: 0, down: true, clicks: 1 },
      { kind: "move", x: 0.45, y: 0.6 },
      { kind: "button", x: 0.45, y: 0.6, button: 0, down: false, clicks: 1 },
    ]);
  });

  it("does not arm double-tap drag outside timing, distance, slow press, or reversed clock bounds", () => {
    // Timing boundary: > 320ms after tap lift.
    {
      const f = fixture();
      tap(f.touch, 0, 100, 200, 40);
      f.events.length = 0;
      f.touch.down(1, { x: 100, y: 200 }, 40 + SCREEN_TOUCH_DOUBLE_TAP_DRAG_MS + 1);
      f.touch.move(1, { x: 140, y: 200 });
      f.touch.up(1, 500);
      expect(buttons(f.events)).toEqual([]);
      expect(f.events).toEqual([{ kind: "move", x: 0.35, y: 0.5 }]);
    }

    // Distance boundary: > 24px from first tap.
    {
      const f = fixture();
      tap(f.touch, 0, 100, 200, 40);
      f.events.length = 0;
      f.touch.down(1, { x: 100 + SCREEN_TOUCH_DOUBLE_TAP_DRAG_RADIUS + 1, y: 200 }, 120);
      f.touch.move(1, { x: 180, y: 200 });
      f.touch.up(1, 220);
      expect(buttons(f.events)).toEqual([]);
      expect(f.events).toEqual([{ kind: "move", x: 0.45, y: 0.5 }]);
    }

    // Slow first press (> 320ms held before lift, still < 550ms right-click) does not arm drag.
    {
      const f = fixture();
      tap(f.touch, 0, 100, 200, SCREEN_TOUCH_DOUBLE_TAP_DRAG_MS + 20);
      f.events.length = 0;
      f.touch.down(1, { x: 100, y: 200 }, SCREEN_TOUCH_DOUBLE_TAP_DRAG_MS + 80);
      f.touch.move(1, { x: 140, y: 200 });
      f.touch.up(1, 500);
      expect(buttons(f.events)).toEqual([]);
      expect(f.events).toEqual([{ kind: "move", x: 0.35, y: 0.5 }]);
    }

    // Reversed clock never arms drag.
    {
      const f = fixture();
      tap(f.touch, 100, 100, 200, 40);
      f.events.length = 0;
      f.touch.down(1, { x: 100, y: 200 }, 50);
      f.touch.move(1, { x: 140, y: 200 });
      f.touch.up(1, 80);
      expect(buttons(f.events)).toEqual([]);
      expect(f.events).toEqual([{ kind: "move", x: 0.35, y: 0.5 }]);
    }
  });

  it.each(["cancel", "two-finger", "control-loss", "resize", "reframe", "fit"] as const)(
    "always releases a double-tap-and-hold drag cleanly on %s without sticking or double-releasing",
    interruption => {
      const f = fixture();
      tap(f.touch, 0, 100, 200, 40);
      f.events.length = 0;

      f.touch.down(1, { x: 100, y: 200 }, 150);
      f.touch.move(1, { x: 140, y: 200 });
      expect(buttons(f.events)).toEqual([
        { kind: "button", x: 0.25, y: 0.5, button: 0, down: true, clicks: 1 },
      ]);

      if (interruption === "cancel") {
        f.touch.cancel();
      } else if (interruption === "two-finger") {
        f.touch.down(2, { x: 260, y: 200 }, 200);
      } else if (interruption === "control-loss") {
        f.touch.setControl(false);
      } else if (interruption === "resize") {
        f.touch.resize({ width: 500, height: 400, imageWidth: 800, imageHeight: 400 });
      } else if (interruption === "reframe") {
        f.touch.reframe({ width: 400, height: 300, imageWidth: 800, imageHeight: 400 });
      } else {
        f.touch.fit();
      }

      // Redundant follow-up cleanup/lift must never double-release or emit a tap.
      f.touch.cancel();
      f.touch.up(1, 300);
      f.touch.up(2, 310);

      expect(buttons(f.events)).toEqual([
        { kind: "button", x: 0.25, y: 0.5, button: 0, down: true, clicks: 1 },
        { kind: "button", x: 0.35, y: 0.5, button: 0, down: false, clicks: 1 },
      ]);
    },
  );

  it("cancels pending double-tap drag arming cleanly when a second finger lands for scroll", () => {
    const f = fixture();
    tap(f.touch, 0, 100, 200, 40);
    f.events.length = 0;

    f.touch.down(1, { x: 100, y: 200 }, 140);
    f.touch.down(2, { x: 300, y: 200 }, 150);
    f.touch.move(1, { x: 100, y: 220 });
    f.touch.move(2, { x: 300, y: 220 });
    f.touch.flush();
    f.touch.up(1, 200);
    f.touch.up(2, 200);

    expect(buttons(f.events)).toEqual([]);
    expect(f.events[0]).toEqual({ kind: "move", x: 0.5, y: 0.5 });
    expect(f.events[1]).toMatchObject({ kind: "wheel", x: 0.5, y: 0.5, dx: 0, dy: -20 });
  });

  it("supports explicit toolbar drag-mode toggle and releases cleanly on lift, toggle-off, cancel, and disconnect", () => {
    const f = fixture();
    expect(f.touch.dragMode).toBe(false);
    f.touch.setDragMode(true);
    expect(f.touch.dragMode).toBe(true);

    // Normal one-finger drag holds and releases left button cleanly.
    f.touch.down(1, { x: 100, y: 200 }, 0);
    f.touch.move(1, { x: 160, y: 220 });
    f.touch.up(1, 100);
    expect(f.events).toEqual([
      { kind: "button", x: 0.25, y: 0.5, button: 0, down: true, clicks: 1 },
      { kind: "move", x: 0.4, y: 0.6 },
      { kind: "button", x: 0.4, y: 0.6, button: 0, down: false, clicks: 1 },
    ]);

    // Tap and long-press still work while drag mode is enabled.
    f.events.length = 0;
    tap(f.touch, 500, 100, 200, 40);
    f.touch.down(1, { x: 200, y: 200 }, 1000);
    f.touch.hold(1000 + SCREEN_TOUCH_HOLD_MS);
    f.touch.up(1, 1600);
    expect(buttons(f.events).map(event => [event.button, event.down])).toEqual([
      [0, true], [0, false],
      [2, true], [2, false],
    ]);

    // Disabling drag mode mid-drag releases left button immediately and suppresses stray follow-up moves/tap.
    f.events.length = 0;
    f.touch.down(1, { x: 100, y: 200 }, 2000);
    f.touch.move(1, { x: 140, y: 200 });
    f.touch.setDragMode(false);
    f.touch.move(1, { x: 180, y: 200 });
    f.touch.up(1, 2100);
    expect(f.events).toEqual([
      { kind: "button", x: 0.25, y: 0.5, button: 0, down: true, clicks: 1 },
      { kind: "move", x: 0.35, y: 0.5 },
      { kind: "button", x: 0.35, y: 0.5, button: 0, down: false, clicks: 1 },
    ]);

    // After disabling drag mode, single-finger move returns to pointer-only movement.
    f.events.length = 0;
    f.touch.down(1, { x: 100, y: 200 }, 2500);
    f.touch.move(1, { x: 160, y: 200 });
    f.touch.up(1, 2600);
    expect(buttons(f.events)).toEqual([]);
    expect(f.events).toEqual([{ kind: "move", x: 0.4, y: 0.5 }]);

    // Disconnect / control loss mid-drag releases held button exactly once even if cancel/up follow.
    f.events.length = 0;
    f.touch.setDragMode(true);
    f.touch.down(1, { x: 100, y: 200 }, 3000);
    f.touch.move(1, { x: 160, y: 200 });
    f.touch.setControl(false);
    f.touch.cancel();
    f.touch.up(1, 3100);
    expect(buttons(f.events)).toEqual([
      { kind: "button", x: 0.25, y: 0.5, button: 0, down: true, clicks: 1 },
      { kind: "button", x: 0.4, y: 0.5, button: 0, down: false, clicks: 1 },
    ]);

    // While viewing (not controlling), drag mode still pans locally and emits zero remote events.
    f.events.length = 0;
    f.touch.down(1, { x: 100, y: 200 }, 4000);
    f.touch.move(1, { x: 160, y: 200 });
    f.touch.up(1, 4100);
    expect(f.events).toEqual([]);
  });

  it("maps zoomed one-finger pointer moves and pinch zoom accurately", () => {
    const f = fixture();
    // Pinch zoom to 2x.
    f.touch.down(1, { x: 100, y: 200 }, 0);
    f.touch.down(2, { x: 300, y: 200 }, 0);
    f.touch.move(1, { x: 0, y: 200 });
    f.touch.move(2, { x: 400, y: 200 });
    f.touch.flush();
    f.touch.up(1, 50);
    f.touch.up(2, 50);
    expect(f.touch.transform.zoom).toBe(2);
    expect(f.events).toEqual([]);

    // One-finger move at 2x zoom moves pointer in zoomed coordinates with zero button events.
    f.touch.down(1, { x: 100, y: 200 }, 200);
    f.touch.move(1, { x: 200, y: 200 });
    f.touch.up(1, 260);
    expect(buttons(f.events)).toEqual([]);
    expect(f.events).toEqual([{ kind: "move", x: 0.5, y: 0.5 }]);
  });
});
