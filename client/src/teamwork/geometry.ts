import type { TeamworkCurveStyle, TeamworkEdge, TeamworkLayoutPreset, TeamworkNode, TeamworkPortSide } from "../../../src/client-protocol/teamwork.js";

export const NODE_WIDTH = 256;
/** Layout slot height used for spacing presets and snapping. Cards are
 * usually shorter; edges use each card's measured box instead. */
export const NODE_HEIGHT = 152;
/** Rendered card height before it has been measured (`.teamwork-node` min-height). */
export const NODE_CARD_HEIGHT = 112;
/** Port circles are 14px and centred on the card border. */
export const PORT_RADIUS = 7;
/** Maximum natural width of an edge task pill on a long edge (matches CSS `.teamwork-edge-pill`). */
export const EDGE_LABEL_MAX_WIDTH = 172;
/** Minimum stretch of visible line kept clear next to each port circle. */
export const EDGE_PORT_LINE_CLEARANCE = 16;
/** Below this available width (roughly four CJK characters + padding), a shrunk
 * pill would be too narrow to read cleanly and collapses to a round status chip. */
export const EDGE_LABEL_COLLAPSE_WIDTH = 72;
/** Diameter of the collapsed round status chip (px). */
export const EDGE_CHIP_SIZE = 22;

export type EdgeLabelMode = "full" | "shrunk" | "chip";

export interface LabelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Point {
  x: number;
  y: number;
}

export type PortSide = TeamworkPortSide;

/** Sides an edge must use; an end left out is chosen by the router. */
export interface PortPins {
  from?: PortSide;
  to?: PortSide;
}

/** A card's rendered box on the canvas, in world coordinates. */
export interface NodeBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AdaptiveEdgeGeometry {
  d: string;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  labelX: number;
  labelY: number;
  /** How the edge's task label fits along the clear span of the line. */
  labelMode: EdgeLabelMode;
  /** Maximum pill width (px) at `(labelX, labelY)` (22px in chip mode, up to 172px otherwise). */
  labelMaxWidth: number;
  /** Clear horizontal width (px, up to 172px) available for a standard pill along this edge. */
  labelAvailableWidth: number;
  angleDeg: number;
  kind: "straight" | "bezier" | "twin-arc" | "step";
  length: number;
  fromSide: PortSide;
  toSide: PortSide;
  /** Which end of a curve between facing ports meets its port at an angle. */
  arcEnd: ArcEnd;
}

/** A curve between facing ports leaves one port straight out and bows out
 * to the other in one arc. The angled end is the target, unless the source
 * fans out to several cards and the target takes only this edge: then the
 * branches spread from the source and each enters its card straight. */
export type ArcEnd = "start" | "end";

const SIDES: readonly PortSide[] = ["top", "right", "bottom", "left"];
const NORMALS: Record<PortSide, Point> = {
  top: { x: 0, y: -1 },
  right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
};
/** Clearance kept between an edge and any card it passes. */
const CLEARANCE = 12;
/** How far an arc runs straight out of its port before it bends, as a share
 * of the distance between the two ports along that port's direction. */
const ARC_REACH = 0.8;
const LABEL_HEIGHT = 24;
const HIT = 1500;

export function nodeBox(node: Pick<TeamworkNode, "id" | "x" | "y">, size?: { w: number; h: number }): NodeBox {
  return { id: node.id, x: node.x, y: node.y, w: size?.w ?? NODE_WIDTH, h: size?.h ?? NODE_CARD_HEIGHT };
}

/** Centre of the port circle drawn on a card's side. */
export function portCenter(box: NodeBox, side: PortSide): Point {
  if (side === "top") return { x: box.x + box.w / 2, y: box.y };
  if (side === "bottom") return { x: box.x + box.w / 2, y: box.y + box.h };
  if (side === "left") return { x: box.x, y: box.y + box.h / 2 };
  return { x: box.x + box.w, y: box.y + box.h / 2 };
}

function cubicPoint(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
    y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
  };
}

function inside(p: Point, box: NodeBox, pad: number): boolean {
  return p.x > box.x - pad && p.x < box.x + box.w + pad && p.y > box.y - pad && p.y < box.y + box.h + pad;
}

function polylineLength(points: readonly Point[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  return total;
}

/** Point at a fraction of a polyline's length. */
function along(points: readonly Point[], fraction: number): Point {
  const target = polylineLength(points) * Math.min(1, Math.max(0, fraction));
  let walked = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const step = Math.hypot(b.x - a.x, b.y - a.y);
    if (walked + step >= target && step > 0) {
      const k = (target - walked) / step;
      return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
    }
    walked += step;
  }
  return points[points.length - 1];
}

/** A drawn curve never gets more points than this, so cards placed very far
 * apart cannot stall the layout. */
const MAX_CURVE_SAMPLES = 96;

function curveSamples(p0: Point, p1: Point, p2: Point, p3: Point): Point[] {
  const hull = Math.hypot(p1.x - p0.x, p1.y - p0.y) + Math.hypot(p2.x - p1.x, p2.y - p1.y) + Math.hypot(p3.x - p2.x, p3.y - p2.y);
  const n = Number.isFinite(hull) ? Math.min(MAX_CURVE_SAMPLES, Math.max(24, Math.ceil(hull / 12))) : MAX_CURVE_SAMPLES;
  const out: Point[] = [];
  for (let i = 0; i <= n; i++) out.push(cubicPoint(p0, p1, p2, p3, i / n));
  return out;
}

/** Length of the part of segment a→b inside a card grown by `pad` on every side. */
function clipLength(a: Point, b: Point, box: NodeBox, pad: number): number {
  const x0 = box.x - pad;
  const x1 = box.x + box.w + pad;
  const y0 = box.y - pad;
  const y1 = box.y + box.h + pad;
  // Both ends beyond the same side: no overlap.
  if ((a.x <= x0 && b.x <= x0) || (a.x >= x1 && b.x >= x1) || (a.y <= y0 && b.y <= y0) || (a.y >= y1 && b.y >= y1)) return 0;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const limits: Array<[number, number]> = [
    [-dx, a.x - x0],
    [dx, x1 - a.x],
    [-dy, a.y - y0],
    [dy, y1 - a.y],
  ];
  for (const [p, q] of limits) {
    if (p === 0) {
      if (q <= 0) return 0;
      continue;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return 0;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return 0;
      if (r < t1) t1 = r;
    }
  }
  return t1 > t0 ? (t1 - t0) * Math.hypot(dx, dy) : 0;
}

function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
}

function distanceToPolyline(p: Point, points: readonly Point[]): number {
  let best = Infinity;
  for (let i = 1; i < points.length; i++) best = Math.min(best, distanceToSegment(p, points[i - 1], points[i]));
  return best;
}

/** Evenly spaced points over the middle of a path, where two edges between
 * the same cards should be apart (their ends meet at the ports). */
function middleOf(points: readonly Point[], n = 24): Point[] {
  const total = polylineLength(points);
  const out: Point[] = [];
  let walked = 0;
  let i = 1;
  for (let k = 0; k <= n; k++) {
    const target = total * (0.15 + (0.7 * k) / n);
    while (i < points.length - 1 && walked + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y) < target) {
      walked += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
      i++;
    }
    const a = points[i - 1] ?? points[0];
    const b = points[i] ?? a;
    const step = Math.hypot(b.x - a.x, b.y - a.y);
    const t = step > 0 ? Math.min(1, Math.max(0, (target - walked) / step)) : 0;
    out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  }
  return out;
}

/** A polyline with rounded corners. */
function roundedPath(corners: readonly Point[], radius: number): string {
  let d = `M ${f(corners[0].x)} ${f(corners[0].y)}`;
  for (let i = 1; i < corners.length - 1; i++) {
    const prev = corners[i - 1];
    const cur = corners[i];
    const next = corners[i + 1];
    const inLen = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const outLen = Math.hypot(next.x - cur.x, next.y - cur.y);
    const r = Math.min(radius, inLen / 2, outLen / 2);
    const p1 = { x: cur.x - ((cur.x - prev.x) / (inLen || 1)) * r, y: cur.y - ((cur.y - prev.y) / (inLen || 1)) * r };
    const p2 = { x: cur.x + ((next.x - cur.x) / (outLen || 1)) * r, y: cur.y + ((next.y - cur.y) / (outLen || 1)) * r };
    d += ` L ${f(p1.x)} ${f(p1.y)} Q ${f(cur.x)} ${f(cur.y)} ${f(p2.x)} ${f(p2.y)}`;
  }
  const last = corners[corners.length - 1];
  return `${d} L ${f(last.x)} ${f(last.y)}`;
}

/** Drops repeated points and points in the middle of a straight run. */
function simplify(points: readonly Point[]): Point[] {
  const out: Point[] = [];
  for (const p of points) {
    const prev = out[out.length - 1];
    if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) < 0.5) continue;
    const before = out[out.length - 2];
    if (before && prev && Math.abs((prev.x - before.x) * (p.y - prev.y) - (prev.y - before.y) * (p.x - prev.x)) < 0.01) out[out.length - 1] = p;
    else out.push(p);
  }
  return out;
}

const f = (n: number) => n.toFixed(1);

interface Route {
  /** SVG path data; built only for the route that is kept. */
  draw: () => string;
  /** The drawn path as a polyline, start to end, used for hit tests and labels. */
  samples: Point[];
  length: number;
  kind: AdaptiveEdgeGeometry["kind"];
  start: Point;
  end: Point;
  fromSide: PortSide;
  toSide: PortSide;
  arcEnd: ArcEnd;
}

/** Builds one path between two ports. `bend` pushes the curve sideways to
 * clear a card that sits between the two ends. */
function buildRoute(from: NodeBox, to: NodeBox, fromSide: PortSide, toSide: PortSide, style: TeamworkCurveStyle, bend: number, arcEnd: ArcEnd = "end"): Route {
  const ns = NORMALS[fromSide];
  const ne = NORMALS[toSide];
  const ps = portCenter(from, fromSide);
  const pe = portCenter(to, toSide);
  // The line leaves from the outside of the port circle and the arrow tip
  // stops on the outside of the target port circle.
  const start = { x: ps.x + ns.x * PORT_RADIUS, y: ps.y + ns.y * PORT_RADIUS };
  const end = { x: pe.x + ne.x * (PORT_RADIUS + 1), y: pe.y + ne.y * (PORT_RADIUS + 1) };
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dist = Math.hypot(dx, dy) || 1;

  if (style === "straight") {
    return { draw: () => `M ${f(start.x)} ${f(start.y)} L ${f(end.x)} ${f(end.y)}`, samples: [start, end], length: dist, kind: "straight", start, end, fromSide, toSide, arcEnd };
  }

  if (style === "step") {
    const lead = 18;
    const a = { x: start.x + ns.x * lead, y: start.y + ns.y * lead };
    const b = { x: end.x + ne.x * lead, y: end.y + ne.y * lead };
    const horizontalStart = ns.y === 0;
    const horizontalEnd = ne.y === 0;
    let middle: Point[];
    if (horizontalStart && horizontalEnd) {
      const midX = (a.x + b.x) / 2 + bend;
      middle = [{ x: midX, y: a.y }, { x: midX, y: b.y }];
    } else if (!horizontalStart && !horizontalEnd) {
      const midY = (a.y + b.y) / 2 + bend;
      middle = [{ x: a.x, y: midY }, { x: b.x, y: midY }];
    } else if (horizontalStart) {
      middle = [{ x: b.x, y: a.y }];
    } else {
      middle = [{ x: a.x, y: b.y }];
    }
    const corners = simplify([start, a, ...middle, b, end]);
    return { draw: () => roundedPath(corners, 12), samples: corners, length: polylineLength(corners), kind: "step", start, end, fromSide, toSide, arcEnd };
  }

  // Ports that face each other on one line give a straight segment in auto mode.
  const facing = ns.x * dx + ns.y * dy > 0 && ne.x * -dx + ne.y * -dy > 0;
  const aligned = (ns.y === 0 && Math.abs(dy) < 1.5) || (ns.x === 0 && Math.abs(dx) < 1.5);
  if (style === "auto" && bend === 0 && facing && aligned && ns.x === -ne.x && ns.y === -ne.y) {
    return { draw: () => `M ${f(start.x)} ${f(start.y)} L ${f(end.x)} ${f(end.y)}`, samples: [start, end], length: dist, kind: "straight", start, end, fromSide, toSide, arcEnd };
  }

  const px = -dy / dist;
  const py = dx / dist;
  let c1: Point;
  let c2: Point;
  const forward = ns.x * dx + ns.y * dy;
  if (ns.x === -ne.x && ns.y === -ne.y && forward > 0) {
    // Facing ports: one arc with no reverse bend (see ArcEnd). It is the
    // quadratic through `q`, written as a cubic; a sideways bend moves its
    // middle by 0.75 × bend, as for the curve below.
    const pivot = arcEnd === "start" ? end : start;
    const out = arcEnd === "start" ? ne : ns;
    const reach = forward * ARC_REACH;
    const q = { x: pivot.x + out.x * reach + px * bend * 1.5, y: pivot.y + out.y * reach + py * bend * 1.5 };
    c1 = { x: start.x + ((q.x - start.x) * 2) / 3, y: start.y + ((q.y - start.y) * 2) / 3 };
    c2 = { x: end.x + ((q.x - end.x) * 2) / 3, y: end.y + ((q.y - end.y) * 2) / 3 };
  } else {
    const tension = Math.min(180, Math.max(40, dist * 0.42));
    // A sideways bend may push the curve further out, never back towards a
    // port: a shorter lead turns the line into its port in a tight hook, and
    // the arrowhead, which follows the last direction, no longer lies along it.
    const lead = (c: Point, port: Point, n: Point): Point => {
      const short = tension - ((c.x - port.x) * n.x + (c.y - port.y) * n.y);
      return short > 0 ? { x: c.x + n.x * short, y: c.y + n.y * short } : c;
    };
    c1 = lead({ x: start.x + ns.x * tension + px * bend, y: start.y + ns.y * tension + py * bend }, start, ns);
    c2 = lead({ x: end.x + ne.x * tension + px * bend, y: end.y + ne.y * tension + py * bend }, end, ne);
  }
  const samples = curveSamples(start, c1, c2, end);
  return {
    draw: () => `M ${f(start.x)} ${f(start.y)} C ${f(c1.x)} ${f(c1.y)}, ${f(c2.x)} ${f(c2.y)}, ${f(end.x)} ${f(end.y)}`,
    samples,
    length: polylineLength(samples),
    kind: "bezier",
    start,
    end,
    fromSide,
    toSide,
    arcEnd,
  };
}

/** Cards a path passes over, and how far it runs over them. Other cards keep
 * a clearance; the path's own two cards must not be crossed at all. */
function collisions(samples: readonly Point[], from: NodeBox, to: NodeBox, obstacles: readonly NodeBox[], budget = Infinity): { hits: number; depth: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of samples) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  let hits = 0;
  let depth = 0;
  const check = (box: NodeBox, pad: number) => {
    // Stop counting once the path already costs more than the caller can use.
    if (hits * HIT + depth * 4 >= budget) return;
    if (!(box.x - pad < maxX && box.x + box.w + pad > minX && box.y - pad < maxY && box.y + box.h + pad > minY)) return;
    let inside = 0;
    for (let i = 1; i < samples.length; i++) inside += clipLength(samples[i - 1], samples[i], box, pad);
    if (inside > 0.5) {
      hits++;
      depth += inside;
    }
  };
  for (const box of obstacles) check(box, CLEARANCE);
  check(from, 0);
  check(to, 0);
  return { hits, depth };
}

/** The other direction between the same two cards, already routed. */
interface Partner {
  route: Route;
  middle: Point[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

function partnerOf(route: Route): Partner {
  const middle = middleOf(route.samples);
  return {
    route,
    middle,
    bounds: {
      minX: Math.min(...middle.map(p => p.x)),
      minY: Math.min(...middle.map(p => p.y)),
      maxX: Math.max(...middle.map(p => p.x)),
      maxY: Math.max(...middle.map(p => p.y)),
    },
  };
}

/** Everything in a route's cost except passing over cards: length, ports
 * that face away, the layout preset, and the other direction's line. */
function baseCost(route: Route, preset: TeamworkLayoutPreset, partner?: Partner): number {
  let cost = route.length;
  const dx = route.end.x - route.start.x;
  const dy = route.end.y - route.start.y;
  const ns = NORMALS[route.fromSide];
  const ne = NORMALS[route.toSide];
  // A port that faces away from the other card makes a loop; allow it only
  // when it is the way around a card.
  if (ns.x * dx + ns.y * dy < 0) cost += 90;
  if (ne.x * -dx + ne.y * -dy < 0) cost += 90;
  if (preset === "horizontal" && (route.fromSide !== "right" || route.toSide !== "left")) cost += 40;
  if (preset === "vertical" && (route.fromSide !== "bottom" || route.toSide !== "top")) cost += 40;
  if (partner) {
    // The second direction takes other ports when it can do so without
    // crossing a card, at either end. Where it has to share them, its middle
    // is pushed away from the first one (see closeness).
    if (route.fromSide === partner.route.toSide) cost += 300;
    if (route.toSide === partner.route.fromSide) cost += 300;
  }
  return cost;
}

/** Share of a route's middle that runs within 16px of the other direction's. */
function closeness(route: Route, partner: Partner): number {
  const middle = middleOf(route.samples);
  const near = 16;
  const { minX, minY, maxX, maxY } = partner.bounds;
  let close = 0;
  for (const p of middle) {
    if (p.x < minX - near || p.x > maxX + near || p.y < minY - near || p.y > maxY + near) continue;
    if (distanceToPolyline(p, partner.middle) < near) close++;
  }
  return close / middle.length;
}

/** Lane offset of the detour grid from each card, beyond the clearance, so
 * rounded corners still keep the clearance. */
const LANE = CLEARANCE + 10;
const BEND_COST = 24;

class MinHeap {
  private keys: number[] = [];
  private values: number[] = [];
  get size() {
    return this.keys.length;
  }
  push(key: number, value: number) {
    const keys = this.keys;
    const values = this.values;
    let i = keys.length;
    keys.push(key);
    values.push(value);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (keys[parent] <= key) break;
      keys[i] = keys[parent];
      values[i] = values[parent];
      i = parent;
    }
    keys[i] = key;
    values[i] = value;
  }
  pop(): [number, number] {
    const keys = this.keys;
    const values = this.values;
    const top: [number, number] = [keys[0], values[0]];
    const lastKey = keys.pop()!;
    const lastValue = values.pop()!;
    if (keys.length) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        let mk = lastKey;
        if (l < keys.length && keys[l] < mk) {
          m = l;
          mk = keys[l];
        }
        if (r < keys.length && keys[r] < mk) m = r;
        if (m === i) break;
        keys[i] = keys[m];
        values[i] = values[m];
        i = m;
      }
      keys[i] = lastKey;
      values[i] = lastValue;
    }
    return top;
  }
}

const DIRS: readonly Point[] = [
  { x: 1, y: 0 },
  { x: -1, y: 0 },
  { x: 0, y: 1 },
  { x: 0, y: -1 },
];
const dirIndex = (n: Point) => DIRS.findIndex(d => d.x === n.x && d.y === n.y);

/** A detour is drawn only when it is clearly better than a curve that is
 * bent sideways, which reads more like the other edges. */
const DETOUR_COST = 60;

/** When no curve clears the cards, finds the shortest path with few corners
 * along lanes beside the cards, from any port of one card to any port of the
 * other, and draws it with rounded corners. The search looks near the two
 * cards first and over the whole canvas only if that fails. */
function detourRoute(from: NodeBox, to: NodeBox, obstacles: readonly NodeBox[], style: TeamworkCurveStyle, preset: TeamworkLayoutPreset, partner?: Partner, pins: PortPins = {}): Route | undefined {
  const near = 240;
  const window = {
    minX: Math.min(from.x, to.x) - near,
    maxX: Math.max(from.x + from.w, to.x + to.w) + near,
    minY: Math.min(from.y, to.y) - near,
    maxY: Math.max(from.y + from.h, to.y + to.h) + near,
  };
  const inWindow = obstacles.filter(box => box.x - CLEARANCE < window.maxX && box.x + box.w + CLEARANCE > window.minX && box.y - CLEARANCE < window.maxY && box.y + box.h + CLEARANCE > window.minY);
  return searchDetour(from, to, inWindow, obstacles, style, preset, partner, pins, window)
    ?? (inWindow.length < obstacles.length ? searchDetour(from, to, obstacles, obstacles, style, preset, partner, pins) : undefined);
}

/** Search arrays shared by every detour search; a generation stamp marks
 * which entries belong to the current search, so they are never cleared. */
const buffers = { size: 0, cost: new Float64Array(0), parent: new Int32Array(0), stamp: new Uint32Array(0), generation: 0 };
function searchBuffers(states: number) {
  if (states > buffers.size || buffers.generation >= 0xfffffffe) {
    const size = Math.max(states, buffers.size * 2);
    buffers.size = size;
    buffers.cost = new Float64Array(size);
    buffers.parent = new Int32Array(size);
    buffers.stamp = new Uint32Array(size);
    buffers.generation = 0;
  }
  buffers.generation++;
  return buffers;
}

function searchDetour(
  from: NodeBox,
  to: NodeBox,
  scope: readonly NodeBox[],
  obstacles: readonly NodeBox[],
  style: TeamworkCurveStyle,
  preset: TeamworkLayoutPreset,
  partner: Partner | undefined,
  pins: PortPins,
  window?: { minX: number; maxX: number; minY: number; maxY: number },
): Route | undefined {
  const blockers = [...scope, from, to];
  const blocked = (p: Point) => blockers.some(box => inside(p, box, CLEARANCE));
  const crosses = (a: Point, b: Point, boxes: readonly NodeBox[]) => boxes.some(box => clipLength(a, b, box, CLEARANCE) > 0);
  const lead = PORT_RADIUS + LANE;
  const ports = (box: NodeBox, other: NodeBox, source: boolean, pin?: PortSide) =>
    (pin ? [pin] : SIDES).map(side => {
      const n = NORMALS[side];
      const c = portCenter(box, side);
      const tipGap = source ? PORT_RADIUS : PORT_RADIUS + 1;
      const toward = { x: other.x + other.w / 2 - (box.x + box.w / 2), y: other.y + other.h / 2 - (box.y + box.h / 2) };
      let penalty = n.x * toward.x + n.y * toward.y < 0 ? 90 : 0;
      if (preset === "horizontal" && side !== (source ? "right" : "left")) penalty += 20;
      if (preset === "vertical" && side !== (source ? "bottom" : "top")) penalty += 20;
      return { side, n, tip: { x: c.x + n.x * tipGap, y: c.y + n.y * tipGap }, lead: { x: c.x + n.x * lead, y: c.y + n.y * lead }, penalty };
    }).filter(port => !blocked(port.lead) && !crosses(port.tip, port.lead, obstacles));
  const sources = ports(from, to, true, pins.from);
  const targets = ports(to, from, false, pins.to);
  if (!sources.length || !targets.length) return undefined;

  const lines = (leads: number[], edges: number[], min: number, max: number) => {
    const sorted = [...new Set([...leads, ...edges.filter(v => v >= min && v <= max), ...(window ? [min, max] : [])].filter(Number.isFinite))].sort((a, b) => a - b);
    const out: number[] = [];
    for (let i = 0; i < sorted.length; i++) {
      // A midway line lets the path through a gap too narrow for two lanes.
      const gap = i ? sorted[i] - sorted[i - 1] : 0;
      if (gap > 4 && gap < 2 * (LANE + CLEARANCE)) out.push((sorted[i] + sorted[i - 1]) / 2);
      out.push(sorted[i]);
    }
    return out;
  };
  const ends = [...sources, ...targets];
  const xs = lines(ends.map(port => port.lead.x), blockers.flatMap(box => [box.x - LANE, box.x + box.w + LANE]), window?.minX ?? -Infinity, window?.maxX ?? Infinity);
  const ys = lines(ends.map(port => port.lead.y), blockers.flatMap(box => [box.y - LANE, box.y + box.h + LANE]), window?.minY ?? -Infinity, window?.maxY ?? Infinity);
  const nx = xs.length;
  const ny = ys.length;
  const node = (xi: number, yi: number) => xi * ny + yi;
  const at = (id: number): Point => ({ x: xs[Math.floor(id / ny)], y: ys[id % ny] });
  // Grid points inside a card's clearance, and moves between neighbours that
  // cut through one (0 unknown, 1 open, 2 blocked), worked out once.
  const closed = new Uint8Array(nx * ny);
  for (const box of blockers) {
    for (let xi = 0; xi < nx; xi++) {
      if (!(xs[xi] > box.x - CLEARANCE && xs[xi] < box.x + box.w + CLEARANCE)) continue;
      for (let yi = 0; yi < ny; yi++) if (ys[yi] > box.y - CLEARANCE && ys[yi] < box.y + box.h + CLEARANCE) closed[node(xi, yi)] = 1;
    }
  }
  const moves = new Uint8Array(nx * ny * 2);
  const passable = (id: number, nid: number) => {
    const slot = Math.min(id, nid) * 2 + (Math.abs(nid - id) === 1 ? 1 : 0);
    if (!moves[slot]) moves[slot] = crosses(at(id), at(nid), blockers) ? 2 : 1;
    return moves[slot] === 1;
  };
  const targetXs = targets.map(target => target.lead.x);
  const targetYs = targets.map(target => target.lead.y);
  const heuristic = (p: Point) => {
    let h = Infinity;
    for (let i = 0; i < targetXs.length; i++) h = Math.min(h, Math.abs(p.x - targetXs[i]) + Math.abs(p.y - targetYs[i]));
    return h;
  };
  const { cost, parent, stamp, generation } = searchBuffers(nx * ny * 4);
  const costOf = (state: number) => (stamp[state] === generation ? cost[state] : Infinity);
  const setCost = (state: number, value: number, from: number) => {
    stamp[state] = generation;
    cost[state] = value;
    parent[state] = from;
  };
  const open = new MinHeap();
  const targetAt = new Map<number, (typeof targets)[number]>();
  for (const target of targets) targetAt.set(node(xs.indexOf(target.lead.x), ys.indexOf(target.lead.y)), target);
  const sourceAt = new Map<number, (typeof sources)[number]>();
  for (const source of sources) {
    const state = node(xs.indexOf(source.lead.x), ys.indexOf(source.lead.y)) * 4 + dirIndex(source.n);
    sourceAt.set(state, source);
    if (source.penalty < costOf(state)) {
      setCost(state, source.penalty, -1);
      open.push(source.penalty + heuristic(source.lead), state);
    }
  }
  let best: { total: number; state: number; target: (typeof targets)[number] } | undefined;
  while (open.size) {
    const [estimate, state] = open.pop();
    if (best && estimate >= best.total) break;
    const g = costOf(state);
    const id = state >> 2;
    const dir = state & 3;
    const here = at(id);
    if (estimate > g + heuristic(here) + 1e-6) continue;
    const target = targetAt.get(id);
    if (target) {
      const into = dirIndex({ x: -target.n.x, y: -target.n.y });
      const total = g + target.penalty + (dir === into ? 0 : BEND_COST);
      if (!best || total < best.total) best = { total, state, target };
    }
    const xi = Math.floor(id / ny);
    const yi = id % ny;
    for (let next = 0; next < 4; next++) {
      const d = DIRS[next];
      if (d.x === -DIRS[dir].x && d.y === -DIRS[dir].y) continue;
      const nxi = xi + d.x;
      const nyi = yi + d.y;
      if (nxi < 0 || nyi < 0 || nxi >= nx || nyi >= ny) continue;
      const nid = node(nxi, nyi);
      if (closed[nid] || !passable(id, nid)) continue;
      const thereX = xs[nxi];
      const thereY = ys[nyi];
      const length = Math.abs(thereX - here.x) + Math.abs(thereY - here.y);
      let step = length + (next === dir ? 0 : BEND_COST);
      // Keep off the other direction's line between the same two cards.
      if (partner && distanceToPolyline({ x: (here.x + thereX) / 2, y: (here.y + thereY) / 2 }, partner.middle) < 10) step += length * 1.5;
      const nstate = nid * 4 + next;
      if (g + step < costOf(nstate)) {
        setCost(nstate, g + step, state);
        let h = Infinity;
        for (let i = 0; i < targetXs.length; i++) h = Math.min(h, Math.abs(thereX - targetXs[i]) + Math.abs(thereY - targetYs[i]));
        open.push(g + step + h, nstate);
      }
    }
  }
  if (!best) return undefined;
  const path: Point[] = [];
  let state = best.state;
  let first = state;
  while (state >= 0) {
    path.push(at(state >> 2));
    first = state;
    state = parent[state];
  }
  path.reverse();
  const source = sourceAt.get(first);
  if (!source) return undefined;
  const corners = simplify([source.tip, ...path, best.target.tip]);
  return {
    draw: () => roundedPath(corners, style === "step" ? 12 : 16),
    samples: corners,
    length: polylineLength(corners),
    kind: "step",
    start: source.tip,
    end: best.target.tip,
    fromSide: source.side,
    toSide: best.target.side,
    arcEnd: "end",
  };
}

function bestRoute(
  from: NodeBox,
  to: NodeBox,
  obstacles: readonly NodeBox[],
  style: TeamworkCurveStyle,
  preset: TeamworkLayoutPreset,
  partner?: Partner,
  arcEnd: ArcEnd = "end",
  pins: PortPins = {},
): Route {
  let best: { route: Route; cost: number; hits: number } | undefined;
  const keep = (route: Route, extra = 0) => {
    // Passing over a card only adds cost, so a route that is already dearer
    // than the best one is not checked against the cards.
    let base = baseCost(route, preset, partner) + extra;
    if (best && base >= best.cost) return;
    if (partner) {
      base += closeness(route, partner) * 900;
      if (best && base >= best.cost) return;
    }
    const { hits, depth } = collisions(route.samples, from, to, obstacles, best ? best.cost - base : Infinity);
    const cost = base + hits * HIT + depth * 4;
    if (!best || cost < best.cost) best = { route, cost, hits };
  };
  const consider = (bend: number) => {
    for (const fromSide of pins.from ? [pins.from] : SIDES) {
      for (const toSide of pins.to ? [pins.to] : SIDES) keep(buildRoute(from, to, fromSide, toSide, style, bend, arcEnd));
    }
  };
  // A second direction also tries small sideways shifts, to part from the first.
  for (const bend of partner && style !== "straight" ? [0, 40, -40, 80, -80] : [0]) consider(bend);
  if (best!.hits > 0 && style !== "straight") {
    // A detour along lanes beside the cards sets the bar; a curve bent
    // sideways replaces it when it is clear too and not much longer.
    const detour = detourRoute(from, to, obstacles, style, preset, partner, pins);
    if (detour) keep(detour, DETOUR_COST);
    for (const bend of [70, -70, 140, -140, 220, -220, 320, -320]) consider(bend);
  }
  return best!.route;
}

interface RouteExtent {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface LabelPlacement {
  label: Point;
  labelMode: EdgeLabelMode;
  labelMaxWidth: number;
  labelAvailableWidth: number;
}

/** Sub-polyline covering the first `dist` pixels from the start of `points`. */
function polylinePrefix(points: readonly Point[], dist: number): Point[] {
  if (points.length < 2 || dist <= 0) return [];
  const out: Point[] = [points[0]!];
  let walked = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const step = Math.hypot(b.x - a.x, b.y - a.y);
    if (!Number.isFinite(step)) return [];
    if (step === 0) continue;
    if (walked + step >= dist) {
      const k = (dist - walked) / step;
      out.push({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k });
      return out;
    }
    out.push(b);
    walked += step;
  }
  return out;
}

/** Sub-polyline covering the last `dist` pixels up to the end of `points`. */
function polylineSuffix(points: readonly Point[], dist: number): Point[] {
  return polylinePrefix([...points].reverse(), dist);
}

function portBox(box: NodeBox, side: PortSide): LabelRect {
  const c = portCenter(box, side);
  return { x: c.x - PORT_RADIUS, y: c.y - PORT_RADIUS, w: PORT_RADIUS * 2, h: PORT_RADIUS * 2 };
}

/** Shrinks `maxHalfW` so a centred box `[p.x - hw, p.x + hw] × [p.y - halfH, p.y + halfH]`
 * stays at least `pad` px clear of `rect`. */
function limitHalfWidthByRect(p: Point, halfH: number, maxHalfW: number, rect: LabelRect, pad: number): number {
  const y0 = rect.y - pad;
  const y1 = rect.y + rect.h + pad;
  if (p.y + halfH <= y0 + 1e-6 || p.y - halfH >= y1 - 1e-6) return maxHalfW;
  const x0 = rect.x - pad;
  const x1 = rect.x + rect.w + pad;
  if (p.x >= x0 - 1e-6 && p.x <= x1 + 1e-6) return 0;
  return p.x < x0 ? Math.min(maxHalfW, x0 - p.x) : Math.min(maxHalfW, p.x - x1);
}

/** Shrinks `maxHalfW` so a centred box never touches any segment of a protected port line stub. */
function limitHalfWidthByStub(p: Point, halfH: number, maxHalfW: number, stub: readonly Point[]): number {
  const strokePad = 1.5;
  for (let i = 1; i < stub.length && maxHalfW > 0; i++) {
    const a = stub[i - 1]!;
    const b = stub[i]!;
    const mostlyHorizontal = Math.abs(b.x - a.x) >= Math.abs(b.y - a.y);
    const yPad = mostlyHorizontal ? strokePad : 0;
    const xPad = mostlyHorizontal ? 0 : strokePad;
    const y0 = p.y - halfH - yPad;
    const y1 = p.y + halfH + yPad;
    const segMinY = Math.min(a.y, b.y);
    const segMaxY = Math.max(a.y, b.y);
    if (segMaxY <= y0 + 1e-6 || segMinY >= y1 - 1e-6) continue;
    let tMin = 0;
    let tMax = 1;
    if (Math.abs(b.y - a.y) > 1e-9) {
      const ta = (y0 - a.y) / (b.y - a.y);
      const tb = (y1 - a.y) / (b.y - a.y);
      tMin = Math.max(0, Math.min(ta, tb));
      tMax = Math.min(1, Math.max(ta, tb));
      if (tMax < tMin) continue;
    }
    const xa = a.x + (b.x - a.x) * tMin;
    const xb = a.x + (b.x - a.x) * tMax;
    const sx0 = Math.min(xa, xb) - xPad;
    const sx1 = Math.max(xa, xb) + xPad;
    if (p.x >= sx0 - 1e-6 && p.x <= sx1 + 1e-6) return 0;
    maxHalfW = p.x < sx0 ? Math.min(maxHalfW, sx0 - p.x) : Math.min(maxHalfW, p.x - sx1);
  }
  return Math.max(0, maxHalfW);
}

/** Maximum horizontal width (px, up to `EDGE_LABEL_MAX_WIDTH`) of a box of height `height`
 * centred at `p` that stays clear of all cards, already-placed labels, port circles and port line stubs. */
function maxClearLabelWidth(
  p: Point,
  height: number,
  boxes: readonly NodeBox[],
  placed: readonly LabelRect[],
  startStub: readonly Point[],
  endStub: readonly Point[],
  portBoxes: readonly LabelRect[],
  cardPad: number,
  labelPad: number,
  portPad: number,
): number {
  if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return EDGE_LABEL_MAX_WIDTH;
  const halfH = height / 2;
  let maxHalfW = EDGE_LABEL_MAX_WIDTH / 2;
  for (const box of boxes) {
    maxHalfW = limitHalfWidthByRect(p, halfH, maxHalfW, box, cardPad);
    if (maxHalfW <= 0) return 0;
  }
  for (const other of placed) {
    maxHalfW = limitHalfWidthByRect(p, halfH, maxHalfW, other, labelPad);
    if (maxHalfW <= 0) return 0;
  }
  for (const pb of portBoxes) {
    maxHalfW = limitHalfWidthByRect(p, halfH, maxHalfW, pb, portPad);
    if (maxHalfW <= 0) return 0;
  }
  if (startStub.length >= 2) {
    maxHalfW = limitHalfWidthByStub(p, halfH, maxHalfW, startStub);
    if (maxHalfW <= 0) return 0;
  }
  if (endStub.length >= 2) {
    maxHalfW = limitHalfWidthByStub(p, halfH, maxHalfW, endStub);
    if (maxHalfW <= 0) return 0;
  }
  return Math.max(0, maxHalfW * 2);
}

function deduplicateFractions(fractions: readonly number[]): number[] {
  const out: number[] = [];
  for (const raw of fractions) {
    const clamped = Math.min(0.84, Math.max(0.16, raw));
    if (out.every(existing => Math.abs(existing - clamped) > 1e-4)) out.push(clamped);
  }
  return out;
}

function countRouteCrossings(
  rect: LabelRect,
  otherRoutes?: { edgeId: string; routes: ReadonlyMap<string, Route>; extent: ReadonlyMap<string, RouteExtent> },
): number {
  if (!otherRoutes) return 0;
  let crossings = 0;
  const area = { id: "", ...rect };
  for (const [otherId, other] of otherRoutes.routes) {
    if (otherId === otherRoutes.edgeId) continue;
    const b = otherRoutes.extent.get(otherId)!;
    if (b.maxX < rect.x || b.minX > rect.x + rect.w || b.maxY < rect.y || b.minY > rect.y + rect.h) continue;
    for (let i = 1; i < other.samples.length; i++) {
      if (clipLength(other.samples[i - 1]!, other.samples[i]!, area, 0) > 0) crossings++;
    }
  }
  return crossings;
}

/** Places one edge's label using the two-stage short-edge policy:
 * 1. Keep full width whenever a clear spot fits with >= 16px visible line next to each port.
 * 2. Shrink to fit (`>= EDGE_LABEL_COLLAPSE_WIDTH`) when the clear span is narrower than the natural pill.
 * 3. Collapse to a round status chip (`EDGE_CHIP_SIZE`) when even a shrunk pill would be unreadable. */
function placeEdgeLabel(
  route: Route,
  from: NodeBox,
  to: NodeBox,
  boxes: readonly NodeBox[],
  placed: readonly LabelRect[],
  requestedWidth: number,
  preferredT: number,
  otherRoutes?: { edgeId: string; routes: ReadonlyMap<string, Route>; extent: ReadonlyMap<string, RouteExtent> },
): LabelPlacement {
  const desiredWidth = Math.min(EDGE_LABEL_MAX_WIDTH, Math.max(EDGE_CHIP_SIZE, Math.ceil(requestedWidth)));
  const startStub = polylinePrefix(route.samples, EDGE_PORT_LINE_CLEARANCE);
  const endStub = polylineSuffix(route.samples, EDGE_PORT_LINE_CLEARANCE);
  const ports = [portBox(from, route.fromSide), portBox(to, route.toSide)];
  const primaryTries = deduplicateFractions([0, 0.08, -0.08, 0.16, -0.16, 0.24, -0.24, 0.3, -0.3].map(d => preferredT + d));
  const searchTries = deduplicateFractions([...primaryTries, 0.5, 0.44, 0.56, 0.38, 0.62, 0.32, 0.68, 0.26, 0.74, 0.2, 0.8]);

  // Stage 1: Full-width pill (unchanged on long edges; checks all searchTries before shrinking).
  let fullBest: { p: Point; avail: number; crossings: number } | undefined;
  let bestFullAvail = 0;
  const candidates: Array<{ t: number; p: Point; avail: number }> = [];
  for (const t of searchTries) {
    const p = along(route.samples, t);
    const avail = maxClearLabelWidth(p, LABEL_HEIGHT, boxes, placed, startStub, endStub, ports, 4, 4, 2);
    if (avail > bestFullAvail) bestFullAvail = avail;
    candidates.push({ t, p, avail });
    if (avail + 1e-6 < desiredWidth) continue;
    const rect = { x: p.x - desiredWidth / 2, y: p.y - LABEL_HEIGHT / 2, w: desiredWidth, h: LABEL_HEIGHT };
    const crossings = countRouteCrossings(rect, otherRoutes);
    if (!fullBest || crossings < fullBest.crossings) {
      fullBest = { p, avail, crossings };
      if (crossings === 0) break;
    }
  }
  if (fullBest) {
    return {
      label: fullBest.p,
      labelMode: "full",
      labelMaxWidth: Math.min(EDGE_LABEL_MAX_WIDTH, Math.max(desiredWidth, Math.floor(fullBest.avail + 1e-6))),
      labelAvailableWidth: fullBest.avail,
    };
  }

  // Stage 2 (A): Shrink the pill to fit the clear span (>= EDGE_LABEL_COLLAPSE_WIDTH).
  let shrunkBest: { p: Point; width: number; avail: number; score: number } | undefined;
  for (const { t, p, avail } of candidates) {
    if (avail + 1e-6 >= desiredWidth) continue;
    const width = Math.min(desiredWidth, Math.floor(avail + 1e-6));
    if (width < EDGE_LABEL_COLLAPSE_WIDTH) continue;
    const rect = { x: p.x - width / 2, y: p.y - LABEL_HEIGHT / 2, w: width, h: LABEL_HEIGHT };
    const crossings = countRouteCrossings(rect, otherRoutes);
    const score = width - crossings * 24 - Math.abs(t - preferredT) * 8;
    if (!shrunkBest || score > shrunkBest.score) {
      shrunkBest = { p, width, avail, score };
    }
  }
  if (shrunkBest) {
    return {
      label: shrunkBest.p,
      labelMode: "shrunk",
      labelMaxWidth: shrunkBest.width,
      labelAvailableWidth: shrunkBest.avail,
    };
  }

  // Stage 3 (C): Collapse to a round status chip on the line.
  // Tier 3a: ideal — chip keeps >= 16px visible line next to each port, clears cards and other labels.
  let chipIdeal: { p: Point; crossings: number } | undefined;
  for (const t of searchTries) {
    const p = along(route.samples, t);
    const avail = maxClearLabelWidth(p, EDGE_CHIP_SIZE, boxes, placed, startStub, endStub, ports, 4, 4, 2);
    if (avail + 1e-6 < EDGE_CHIP_SIZE) continue;
    const rect = { x: p.x - EDGE_CHIP_SIZE / 2, y: p.y - EDGE_CHIP_SIZE / 2, w: EDGE_CHIP_SIZE, h: EDGE_CHIP_SIZE };
    const crossings = countRouteCrossings(rect, otherRoutes);
    if (!chipIdeal || crossings < chipIdeal.crossings) {
      chipIdeal = { p, crossings };
      if (crossings === 0) break;
    }
  }
  if (chipIdeal) {
    return {
      label: chipIdeal.p,
      labelMode: "chip",
      labelMaxWidth: EDGE_CHIP_SIZE,
      labelAvailableWidth: bestFullAvail,
    };
  }

  // Tier 3b/3c: ultra-short line (< 16 + 22 + 16 = 54px) where 16px on each side cannot physically fit.
  // Keep off all cards (and port circles while they fit), centring the chip on the visible gap.
  const chipTries = deduplicateFractions([0.5, ...searchTries]);
  const tiers: Array<{ usePorts: boolean; cardPad: number; labelPad: number; portPad: number }> = [
    { usePorts: true, cardPad: 2, labelPad: 2, portPad: 1 },
    { usePorts: false, cardPad: 0, labelPad: 2, portPad: 0 },
    { usePorts: false, cardPad: 0, labelPad: 0, portPad: 0 },
  ];
  for (const tier of tiers) {
    let best: { p: Point; score: number } | undefined;
    for (const t of chipTries) {
      const p = along(route.samples, t);
      const avail = maxClearLabelWidth(
        p,
        EDGE_CHIP_SIZE,
        boxes,
        placed,
        [],
        [],
        tier.usePorts ? ports : [],
        tier.cardPad,
        tier.labelPad,
        tier.portPad,
      );
      if (avail + 1e-6 < EDGE_CHIP_SIZE) continue;
      const rect = { x: p.x - EDGE_CHIP_SIZE / 2, y: p.y - EDGE_CHIP_SIZE / 2, w: EDGE_CHIP_SIZE, h: EDGE_CHIP_SIZE };
      const crossings = countRouteCrossings(rect, otherRoutes);
      const endMargin = Math.min(t, 1 - t) * (Number.isFinite(route.length) ? route.length : 100);
      const score = endMargin - crossings * 6;
      if (!best || score > best.score) best = { p, score };
    }
    if (best) {
      return {
        label: best.p,
        labelMode: "chip",
        labelMaxWidth: EDGE_CHIP_SIZE,
        labelAvailableWidth: bestFullAvail,
      };
    }
  }

  // Tier 3d: cards overlapping during live drag preview (< 22px gap).
  return {
    label: along(route.samples, 0.5),
    labelMode: "chip",
    labelMaxWidth: EDGE_CHIP_SIZE,
    labelAvailableWidth: bestFullAvail,
  };
}

function edgeGeometry(route: Route, placement: LabelPlacement): AdaptiveEdgeGeometry {
  const dx = route.end.x - route.start.x;
  const dy = route.end.y - route.start.y;
  return {
    d: route.draw(),
    startX: route.start.x,
    startY: route.start.y,
    endX: route.end.x,
    endY: route.end.y,
    labelX: placement.label.x,
    labelY: placement.label.y,
    labelMode: placement.labelMode,
    labelMaxWidth: placement.labelMaxWidth,
    labelAvailableWidth: placement.labelAvailableWidth,
    angleDeg: (Math.atan2(dy, dx) * 180) / Math.PI,
    kind: route.kind,
    length: route.length,
    fromSide: route.fromSide,
    toSide: route.toSide,
    arcEnd: route.arcEnd,
  };
}

/** Follow the existing ports during a card drag without searching for a clear route,
 * while applying the same short-edge pill shrink/collapse policy as settled layout. */
export function computeEdgeDragPreview(
  from: NodeBox,
  to: NodeBox,
  ports: Pick<AdaptiveEdgeGeometry, "fromSide" | "toSide" | "arcEnd">,
  style: TeamworkCurveStyle = "auto",
  options: {
    labelWidth?: number;
    obstacles?: readonly NodeBox[];
    placedLabels?: readonly LabelRect[];
    preferredT?: number;
  } = {},
): AdaptiveEdgeGeometry {
  const route = buildRoute(from, to, ports.fromSide, ports.toSide, style, 0, ports.arcEnd);
  const boxes = options.obstacles ?? [from, to];
  const placement = placeEdgeLabel(
    route,
    from,
    to,
    boxes,
    options.placedLabels ?? [],
    options.labelWidth ?? 76,
    options.preferredT ?? 0.5,
  );
  return edgeGeometry(route, placement);
}

/** Lays out every edge of a canvas at once: each edge joins two port
 * circles, avoids other cards, and gets a label spot that covers no card
 * and no other label. An end with a chosen side always uses that side. */
export function computeEdgeLayout(
  boxes: readonly NodeBox[],
  edges: readonly (Pick<TeamworkEdge, "id" | "fromNodeId" | "toNodeId" | "curveStyle"> & Partial<Pick<TeamworkEdge, "relation" | "fromPort" | "toPort">>)[],
  options: { layoutPreset?: TeamworkLayoutPreset; labelWidth?: (edgeId: string) => number } = {},
): Map<string, AdaptiveEdgeGeometry> {
  const preset = options.layoutPreset ?? "free";
  const byId = new Map(boxes.map(box => [box.id, box]));
  const routes = new Map<string, Route>();
  const outCount = new Map<string, number>();
  const inCount = new Map<string, number>();
  for (const edge of edges) {
    outCount.set(edge.fromNodeId, (outCount.get(edge.fromNodeId) ?? 0) + 1);
    inCount.set(edge.toNodeId, (inCount.get(edge.toNodeId) ?? 0) + 1);
  }

  // Between two cards joined both ways, the forward edge is routed first and
  // the return edge (a review loop, else the later ID) fits around it, so the
  // result does not depend on the order the edges are stored in.
  const reverseOf = (edge: (typeof edges)[number]) => edges.find(other => other.id !== edge.id && other.fromNodeId === edge.toNodeId && other.toNodeId === edge.fromNodeId);
  const isReturn = (edge: (typeof edges)[number]) => {
    const reverse = reverseOf(edge);
    if (!reverse) return false;
    const loop = edge.relation === "review_loop";
    if (loop !== (reverse.relation === "review_loop")) return loop;
    return edge.id > reverse.id;
  };
  for (const edge of [...edges.filter(edge => !isReturn(edge)), ...edges.filter(isReturn)]) {
    const from = byId.get(edge.fromNodeId);
    const to = byId.get(edge.toNodeId);
    if (!from || !to || from.id === to.id) continue;
    const reverse = reverseOf(edge);
    const reverseRoute = reverse && isReturn(edge) ? routes.get(reverse.id) : undefined;
    const obstacles = boxes.filter(box => box.id !== from.id && box.id !== to.id);
    const arcEnd: ArcEnd = (outCount.get(from.id) ?? 0) > 1 && (inCount.get(to.id) ?? 0) <= 1 ? "start" : "end";
    routes.set(
      edge.id,
      bestRoute(from, to, obstacles, edge.curveStyle ?? "auto", preset, reverseRoute && partnerOf(reverseRoute), arcEnd, { from: edge.fromPort, to: edge.toPort }),
    );
  }

  const extent = new Map<string, RouteExtent>(
    [...routes].map(([id, route]) => {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of route.samples) {
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x);
        maxY = Math.max(maxY, p.y);
      }
      return [id, { minX, minY, maxX, maxY }];
    }),
  );
  const placed: LabelRect[] = [];
  const result = new Map<string, AdaptiveEdgeGeometry>();
  for (const edge of edges) {
    const route = routes.get(edge.id);
    const from = byId.get(edge.fromNodeId);
    const to = byId.get(edge.toNodeId);
    if (!route || !from || !to) continue;
    const width = options.labelWidth?.(edge.id) ?? 76;
    // Fan-out labels sit near their own target and fan-in labels near their
    // own source, where the lines have already separated.
    const fanOut = (outCount.get(edge.fromNodeId) ?? 0) > 1;
    const fanIn = (inCount.get(edge.toNodeId) ?? 0) > 1;
    const preferred = fanOut && !fanIn ? 0.66 : fanIn && !fanOut ? 0.34 : 0.5;
    const placement = placeEdgeLabel(route, from, to, boxes, placed, width, preferred, { edgeId: edge.id, routes, extent });
    const placedW = placement.labelMode === "chip" ? EDGE_CHIP_SIZE : Math.min(Math.ceil(width), placement.labelMaxWidth);
    const placedH = placement.labelMode === "chip" ? EDGE_CHIP_SIZE : LABEL_HEIGHT;
    placed.push({ x: placement.label.x - placedW / 2, y: placement.label.y - placedH / 2, w: placedW, h: placedH });
    result.set(edge.id, edgeGeometry(route, placement));
  }
  return result;
}

/** Single-edge convenience wrapper around {@link computeEdgeLayout}. */
export function computeAdaptiveEdgePath(
  fromNode: Pick<TeamworkNode, "id" | "x" | "y">,
  toNode: Pick<TeamworkNode, "id" | "x" | "y">,
  options: {
    curveStyle?: TeamworkCurveStyle;
    layoutPreset?: TeamworkLayoutPreset;
    obstacles?: readonly Pick<TeamworkNode, "id" | "x" | "y">[];
    labelWidth?: number;
  } = {},
): AdaptiveEdgeGeometry {
  const boxes = new Map<string, NodeBox>();
  for (const node of options.obstacles ?? []) boxes.set(node.id, nodeBox(node));
  boxes.set(fromNode.id, nodeBox(fromNode));
  boxes.set(toNode.id, nodeBox(toNode));
  const edge = { id: "edge", fromNodeId: fromNode.id, toNodeId: toNode.id, curveStyle: options.curveStyle ?? "auto" };
  return computeEdgeLayout([...boxes.values()], [edge], {
    layoutPreset: options.layoutPreset,
    labelWidth: options.labelWidth === undefined ? undefined : () => options.labelWidth!,
  }).get("edge")!;
}

export function hasReverseEdge(edge: TeamworkEdge, edges: readonly TeamworkEdge[]): boolean {
  return edges.some(other => other.id !== edge.id && other.fromNodeId === edge.toNodeId && other.toNodeId === edge.fromNodeId);
}
