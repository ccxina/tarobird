import type { ScreenInputEvent } from "../../src/client-protocol/remote-screen.js";

export const SCREEN_TOUCH_SLOP = 8, SCREEN_TOUCH_HOLD_MS = 550, SCREEN_TOUCH_DOUBLE_TAP_DRAG_MS = 320, SCREEN_TOUCH_DOUBLE_TAP_DRAG_RADIUS = 24, SCREEN_TOUCH_MAX_ZOOM = 4;
export type ScreenPoint = { x: number; y: number };
export type ScreenTransform = { zoom: number; x: number; y: number };
export type ScreenViewport = { width: number; height: number; imageWidth: number; imageHeight: number };
type Finger = { start: ScreenPoint; point: ScreenPoint; at: number };
const distance = (a: ScreenPoint, b: ScreenPoint) => Math.hypot(a.x - b.x, a.y - b.y);
const middle = (a: ScreenPoint, b: ScreenPoint) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

/** Pure touch arbitration. Pointer positions are viewport-local CSS pixels.
 * Pair movement is flushed once per animation frame so two parallel fingers
 * are considered together, rather than mistaking their first event for pinch. */
export class ScreenTouch {
  transform: ScreenTransform = { zoom: 1, x: 0, y: 0 };
  private fingers = new Map<number, Finger>();
  private mode: "idle" | "candidate" | "move" | "drag" | "pan" | "pair" | "pinch" | "scroll" | "consumed" = "idle";
  private control = false;
  private _dragMode = false;
  private dragArmed = false;
  private pair?: { center: ScreenPoint; distance: number; previous: ScreenPoint; transform: ScreenTransform; origin?: ScreenPoint };
  private dragPoint?: ScreenPoint;
  private lastTap?: { point: ScreenPoint; at: number; upAt: number; canDrag: boolean; clicks: 1 | 2 | 3 };
  private initial: ScreenTransform = this.transform;
  constructor(private viewport: ScreenViewport, private emit: (event: ScreenInputEvent) => void, private changed: (transform: ScreenTransform) => void) {}
  get dimensions() {
    const factor = Math.min(this.viewport.width / this.viewport.imageWidth, this.viewport.height / this.viewport.imageHeight);
    return { width: this.viewport.imageWidth * factor, height: this.viewport.imageHeight * factor };
  }
  hasPointer(id: number) { return this.fingers.has(id); }
  get dragMode() { return this._dragMode; }
  setDragMode(value: boolean) {
    if (value === this._dragMode) return;
    this._dragMode = value;
    if (!value && this.mode === "drag") { this.releaseDrag(); this.dragArmed = false; this.mode = this.fingers.size ? "consumed" : "idle"; }
  }
  setControl(value: boolean) { if (value !== this.control) this.cancel(); this.control = value; }
  resize(viewport: ScreenViewport) { this.cancel(); this.viewport = viewport; this.fit(); }
  /** An area of the same width and picture that only gets shorter or taller
   * (a system keyboard) keeps the picture's on-screen scale and top-left
   * corner, within the zoom and pan limits; pinching out still fits the
   * whole picture. Any other change refits exactly like resize(). */
  reframe(viewport: ScreenViewport) {
    const previous = this.viewport, before = this.dimensions, { zoom, x, y } = this.transform;
    if (viewport.width !== previous.width || viewport.imageWidth !== previous.imageWidth || viewport.imageHeight !== previous.imageHeight) return this.resize(viewport);
    this.cancel(); this.viewport = viewport;
    const after = this.dimensions, next = clamp(before.width * zoom / after.width, 1, SCREEN_TOUCH_MAX_ZOOM);
    if (!(after.width > 0 && before.width > 0) || !Number.isFinite(next + before.height)) return this.fit();
    const left = (previous.width - before.width * zoom) / 2 + x, top = (previous.height - before.height * zoom) / 2 + y;
    this.update({ zoom: next, x: left - (viewport.width - after.width * next) / 2, y: top - (viewport.height - after.height * next) / 2 });
  }
  fit() { this.cancel(); this.update({ zoom: 1, x: 0, y: 0 }); }
  private update(transform: ScreenTransform) {
    const { width, height } = this.dimensions, zoom = clamp(transform.zoom, 1, SCREEN_TOUCH_MAX_ZOOM);
    const x = Math.max(0, (width * zoom - this.viewport.width) / 2), y = Math.max(0, (height * zoom - this.viewport.height) / 2);
    this.transform = { zoom, x: clamp(transform.x, -x, x), y: clamp(transform.y, -y, y) }; this.changed(this.transform);
  }
  point(value: ScreenPoint, edge = false): ScreenPoint | undefined {
    const { width, height } = this.dimensions, { zoom, x, y } = this.transform;
    const px = (value.x - (this.viewport.width - width * zoom) / 2 - x) / (width * zoom), py = (value.y - (this.viewport.height - height * zoom) / 2 - y) / (height * zoom);
    if (!Number.isFinite(px + py) || !edge && (px < 0 || py < 0 || px > 1 || py > 1)) return;
    return { x: clamp(px, 0, 1), y: clamp(py, 0, 1) };
  }
  private button(point: ScreenPoint, button: 0 | 2, down: boolean, clicks: 1 | 2 | 3 = 1) { this.emit({ kind: "button", ...point, button, down, clicks }); }
  private releaseDrag() { if (this.mode === "drag" && this.dragPoint) this.button(this.dragPoint, 0, false); this.dragPoint = undefined; }
  down(id: number, point: ScreenPoint, at: number) {
    if (this.fingers.has(id)) return;
    this.fingers.set(id, { start: point, point, at });
    if (this.fingers.size === 1) {
      const last = this.lastTap;
      this.dragArmed = !!(
        this.control &&
        last &&
        last.canDrag &&
        at >= last.upAt &&
        at - last.upAt <= SCREEN_TOUCH_DOUBLE_TAP_DRAG_MS &&
        distance(point, last.point) <= SCREEN_TOUCH_DOUBLE_TAP_DRAG_RADIUS &&
        this.point(point)
      );
      this.mode = "candidate"; this.initial = this.transform;
    } else if (this.fingers.size === 2) {
      this.lastTap = undefined; this.dragArmed = false; this.releaseDrag(); const [a, b] = [...this.fingers.values()].map(value => value.point);
      this.pair = { center: middle(a!, b!), previous: middle(a!, b!), distance: Math.max(1, distance(a!, b!)), transform: this.transform }; this.mode = "pair";
    } else { this.dragArmed = false; this.releaseDrag(); this.mode = "consumed"; }
  }
  move(id: number, point: ScreenPoint) {
    const finger = this.fingers.get(id); if (!finger) return; finger.point = point;
    if (this.fingers.size !== 1 || ["consumed", "pair", "pinch", "scroll"].includes(this.mode)) return;
    if (this.mode === "candidate" && distance(point, finger.start) > SCREEN_TOUCH_SLOP) {
      this.lastTap = undefined;
      if (this.control) {
        const origin = this.point(finger.start); if (!origin) { this.dragArmed = false; this.mode = "consumed"; return; }
        if (this._dragMode || this.dragArmed) {
          this.dragArmed = false; this.mode = "drag"; this.dragPoint = origin; this.button(origin, 0, true);
        } else this.mode = "move";
      } else { this.dragArmed = false; this.mode = "pan"; }
    }
    if (this.mode === "drag") { const mapped = this.point(point, true); if (mapped) { this.dragPoint = mapped; this.emit({ kind: "move", ...mapped }); } }
    if (this.mode === "move") { const mapped = this.point(point, true); if (mapped) this.emit({ kind: "move", ...mapped }); }
    if (this.mode === "pan") this.update({ ...this.initial, x: this.initial.x + point.x - finger.start.x, y: this.initial.y + point.y - finger.start.y });
  }
  flush() {
    if (this.fingers.size !== 2 || !this.pair || !["pair", "pinch", "scroll"].includes(this.mode)) return;
    const [a, b] = [...this.fingers.values()].map(value => value.point), center = middle(a!, b!), span = distance(a!, b!), pair = this.pair;
    if (this.mode === "pair") {
      if (!this.control || Math.abs(span - pair.distance) > SCREEN_TOUCH_SLOP && Math.abs(span / pair.distance - 1) > .04) this.mode = "pinch";
      else if (distance(center, pair.center) > SCREEN_TOUCH_SLOP) {
        // Like a trackpad under a resting pointer: the remote pointer moves once
        // to where the two fingers landed and every wheel stays there, so the
        // content under the gesture's start scrolls and the pointer agrees with
        // the wheel. A start in the letterbox scrolls nothing, like a drag.
        const origin = this.point(pair.center); if (!origin) { this.mode = "consumed"; return; }
        pair.origin = origin; this.mode = "scroll"; this.emit({ kind: "move", ...origin });
      } else return;
    }
    if (this.mode === "pinch") {
      const zoom = clamp(pair.transform.zoom * span / pair.distance, 1, SCREEN_TOUCH_MAX_ZOOM), ratio = zoom / pair.transform.zoom;
      this.update({ zoom, x: center.x - this.viewport.width / 2 - (pair.center.x - this.viewport.width / 2 - pair.transform.x) * ratio,
        y: center.y - this.viewport.height / 2 - (pair.center.y - this.viewport.height / 2 - pair.transform.y) * ratio });
    } else {
      this.emit({ kind: "wheel", ...pair.origin!, dx: clamp(pair.previous.x - center.x, -2000, 2000), dy: clamp(pair.previous.y - center.y, -2000, 2000) });
    }
    pair.previous = center;
  }
  hold(at: number) {
    if (!this.control || this.mode !== "candidate" || this.fingers.size !== 1) return;
    const finger = [...this.fingers.values()][0]!;
    if (at - finger.at < SCREEN_TOUCH_HOLD_MS || distance(finger.point, finger.start) > SCREEN_TOUCH_SLOP) return;
    this.lastTap = undefined;
    if (this.dragArmed) {
      this.dragArmed = false;
      const origin = this.point(finger.start); if (!origin) { this.mode = "consumed"; return; }
      this.mode = "drag"; this.dragPoint = origin; this.button(origin, 0, true);
      return;
    }
    const point = this.point(finger.point); if (point) { this.button(point, 2, true); this.button(point, 2, false); }
    this.mode = "consumed";
  }
  up(id: number, at?: number) {
    const finger = this.fingers.get(id); if (!finger) return;
    this.flush();
    if (this.fingers.size === 1 && this.mode === "candidate" && this.control) {
      const point = this.point(finger.point), last = this.lastTap;
      if (point) {
        // Like mouse clicks, compare touch-down times and CSS pixel positions.
        // Commit both edges with the same count only after a completed tap.
        const clicks = last && finger.at >= last.at && finger.at - last.at <= 450 && distance(finger.point, last.point) <= 4 && last.clicks < 3 ? (last.clicks + 1) as 2 | 3 : 1;
        const validUp = at === undefined || at >= finger.at;
        const upAt = at !== undefined && validUp ? at : finger.at;
        const canDrag = validUp && upAt - finger.at <= SCREEN_TOUCH_DOUBLE_TAP_DRAG_MS;
        this.lastTap = { point: { ...finger.point }, at: finger.at, upAt, canDrag, clicks };
        this.button(point, 0, true, clicks); this.button(point, 0, false, clicks);
      } else this.lastTap = undefined;
    }
    this.releaseDrag(); this.dragArmed = false; this.fingers.delete(id); this.mode = this.fingers.size ? "consumed" : "idle"; this.pair = undefined;
  }
  cancel() { this.releaseDrag(); this.fingers.clear(); this.pair = undefined; this.lastTap = undefined; this.dragArmed = false; this.mode = "idle"; }
}
