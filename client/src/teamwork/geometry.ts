import type { TeamworkCurveStyle, TeamworkEdge, TeamworkLayoutPreset, TeamworkNode } from "../../../src/client-protocol/teamwork.js";

export const NODE_WIDTH = 256;
/** Layout slot height used for spacing presets and snapping. Cards are
 * usually shorter; edges use each card's measured box instead. */
export const NODE_HEIGHT = 152;
/** Rendered card height before it has been measured (`.teamwork-node` min-height). */
export const NODE_CARD_HEIGHT = 112;
/** Port circles are 14px and centred on the card border. */
export const PORT_RADIUS = 7;

export interface Point {
  x: number;
  y: number;
}

export type PortSide = "top" | "right" | "bottom" | "left";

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
  angleDeg: number;
  kind: "straight" | "bezier" | "twin-arc" | "step";
  length: number;
  fromSide: PortSide;
  toSide: PortSide;
}

const SIDES: readonly PortSide[] = ["top", "right", "bottom", "left"];
const NORMALS: Record<PortSide, Point> = {
  top: { x: 0, y: -1 },
  right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
};
/** Clearance kept between an edge and any card it passes. */
const CLEARANCE = 12;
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

function densify(points: readonly Point[], step = 10): Point[] {
  const out: Point[] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / step));
    for (let k = 1; k <= n; k++) out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
  }
  return out;
}

const f = (n: number) => n.toFixed(1);

interface Route {
  d: string;
  /** Points along the drawn path, start to end, used for hit tests and labels. */
  samples: Point[];
  kind: AdaptiveEdgeGeometry["kind"];
  start: Point;
  end: Point;
  fromSide: PortSide;
  toSide: PortSide;
}

/** Builds one path between two ports. `bend` pushes the curve sideways to
 * clear a card that sits between the two ends. */
function buildRoute(from: NodeBox, to: NodeBox, fromSide: PortSide, toSide: PortSide, style: TeamworkCurveStyle, bend: number): Route {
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
    return {
      d: `M ${f(start.x)} ${f(start.y)} L ${f(end.x)} ${f(end.y)}`,
      samples: densify([start, end]),
      kind: "straight",
      start,
      end,
      fromSide,
      toSide,
    };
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
    const corners = [start, a, ...middle, b, end].filter((p, i, all) => i === 0 || Math.hypot(p.x - all[i - 1].x, p.y - all[i - 1].y) > 0.5);
    let d = `M ${f(corners[0].x)} ${f(corners[0].y)}`;
    for (let i = 1; i < corners.length - 1; i++) {
      const prev = corners[i - 1];
      const cur = corners[i];
      const next = corners[i + 1];
      const inLen = Math.hypot(cur.x - prev.x, cur.y - prev.y);
      const outLen = Math.hypot(next.x - cur.x, next.y - cur.y);
      const r = Math.min(12, inLen / 2, outLen / 2);
      const p1 = { x: cur.x - ((cur.x - prev.x) / (inLen || 1)) * r, y: cur.y - ((cur.y - prev.y) / (inLen || 1)) * r };
      const p2 = { x: cur.x + ((next.x - cur.x) / (outLen || 1)) * r, y: cur.y + ((next.y - cur.y) / (outLen || 1)) * r };
      d += ` L ${f(p1.x)} ${f(p1.y)} Q ${f(cur.x)} ${f(cur.y)} ${f(p2.x)} ${f(p2.y)}`;
    }
    const last = corners[corners.length - 1];
    d += ` L ${f(last.x)} ${f(last.y)}`;
    return { d, samples: densify(corners), kind: "step", start, end, fromSide, toSide };
  }

  // Ports that face each other on one line give a straight segment in auto mode.
  const facing = ns.x * dx + ns.y * dy > 0 && ne.x * -dx + ne.y * -dy > 0;
  const aligned = (ns.y === 0 && Math.abs(dy) < 1.5) || (ns.x === 0 && Math.abs(dx) < 1.5);
  if (style === "auto" && bend === 0 && facing && aligned && ns.x === -ne.x && ns.y === -ne.y) {
    return {
      d: `M ${f(start.x)} ${f(start.y)} L ${f(end.x)} ${f(end.y)}`,
      samples: densify([start, end]),
      kind: "straight",
      start,
      end,
      fromSide,
      toSide,
    };
  }

  const tension = Math.min(180, Math.max(40, dist * 0.42));
  const px = -dy / dist;
  const py = dx / dist;
  const c1 = { x: start.x + ns.x * tension + px * bend, y: start.y + ns.y * tension + py * bend };
  const c2 = { x: end.x + ne.x * tension + px * bend, y: end.y + ne.y * tension + py * bend };
  const samples: Point[] = [];
  for (let i = 0; i <= 40; i++) samples.push(cubicPoint(start, c1, c2, end, i / 40));
  return {
    d: `M ${f(start.x)} ${f(start.y)} C ${f(c1.x)} ${f(c1.y)}, ${f(c2.x)} ${f(c2.y)}, ${f(end.x)} ${f(end.y)}`,
    samples,
    kind: "bezier",
    start,
    end,
    fromSide,
    toSide,
  };
}

/** Counts path samples that pass over a card. The path's own cards are
 * checked away from its ends so a path cannot cut back through them. */
function collisions(route: Route, from: NodeBox, to: NodeBox, obstacles: readonly NodeBox[]): number {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of route.samples) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const near = obstacles.filter(
    box => box.x - CLEARANCE < maxX && box.x + box.w + CLEARANCE > minX && box.y - CLEARANCE < maxY && box.y + box.h + CLEARANCE > minY,
  );
  let hits = 0;
  const last = route.samples.length - 1;
  route.samples.forEach((p, i) => {
    for (const box of near) if (inside(p, box, CLEARANCE)) hits++;
    // Skip the stretch next to the ports: it starts on the card border.
    const fraction = last ? i / last : 0;
    if (fraction > 0.06 && fraction < 0.94 && (inside(p, from, 2) || inside(p, to, 2))) hits++;
  });
  return hits;
}

function routeCost(route: Route, from: NodeBox, to: NodeBox, obstacles: readonly NodeBox[], preset: TeamworkLayoutPreset): { cost: number; hits: number } {
  const hits = collisions(route, from, to, obstacles);
  let cost = polylineLength(route.samples) + hits * HIT;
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
  return { cost, hits };
}

function bestRoute(
  from: NodeBox,
  to: NodeBox,
  obstacles: readonly NodeBox[],
  style: TeamworkCurveStyle,
  preset: TeamworkLayoutPreset,
  avoid?: { fromSide: PortSide; toSide: PortSide },
): Route {
  let best: { route: Route; cost: number; hits: number } | undefined;
  const consider = (bend: number) => {
    for (const fromSide of SIDES) {
      for (const toSide of SIDES) {
        const route = buildRoute(from, to, fromSide, toSide, style, bend);
        const scored = routeCost(route, from, to, obstacles, preset);
        // A reverse edge between the same two cards uses other ports so the
        // two directions never draw over each other.
        if (avoid && avoid.fromSide === toSide && avoid.toSide === fromSide) scored.cost += 600;
        if (!best || scored.cost < best.cost) best = { route, ...scored };
      }
    }
  };
  consider(0);
  if (best && best.hits > 0 && style !== "straight") {
    for (const bend of [70, -70, 140, -140, 220, -220]) consider(bend);
  }
  return best!.route;
}

function overlaps(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }, pad: number): boolean {
  return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
}

/** Lays out every edge of a canvas at once: each edge joins two port
 * circles, avoids other cards, and gets a label spot that covers no card
 * and no other label. */
export function computeEdgeLayout(
  boxes: readonly NodeBox[],
  edges: readonly Pick<TeamworkEdge, "id" | "fromNodeId" | "toNodeId" | "curveStyle">[],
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

  for (const edge of edges) {
    const from = byId.get(edge.fromNodeId);
    const to = byId.get(edge.toNodeId);
    if (!from || !to || from.id === to.id) continue;
    const reverse = edges.find(other => other.id !== edge.id && other.fromNodeId === edge.toNodeId && other.toNodeId === edge.fromNodeId);
    const reverseRoute = reverse ? routes.get(reverse.id) : undefined;
    const obstacles = boxes.filter(box => box.id !== from.id && box.id !== to.id);
    routes.set(
      edge.id,
      bestRoute(from, to, obstacles, edge.curveStyle ?? "auto", preset, reverseRoute && { fromSide: reverseRoute.fromSide, toSide: reverseRoute.toSide }),
    );
  }

  const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
  const result = new Map<string, AdaptiveEdgeGeometry>();
  for (const edge of edges) {
    const route = routes.get(edge.id);
    if (!route) continue;
    const width = options.labelWidth?.(edge.id) ?? 76;
    // Fan-out labels sit near their own target and fan-in labels near their
    // own source, where the lines have already separated.
    const fanOut = (outCount.get(edge.fromNodeId) ?? 0) > 1;
    const fanIn = (inCount.get(edge.toNodeId) ?? 0) > 1;
    const preferred = fanOut && !fanIn ? 0.66 : fanIn && !fanOut ? 0.34 : 0.5;
    const tries = [0, 0.08, -0.08, 0.16, -0.16, 0.24, -0.24, 0.3, -0.3].map(delta => Math.min(0.84, Math.max(0.16, preferred + delta)));
    // Prefer a spot that also leaves other edges' lines uncovered.
    let label = along(route.samples, preferred);
    let fewest = Infinity;
    for (const t of tries) {
      const p = along(route.samples, t);
      const rect = { x: p.x - width / 2, y: p.y - LABEL_HEIGHT / 2, w: width, h: LABEL_HEIGHT };
      if (boxes.some(box => overlaps(rect, box, 4)) || placed.some(other => overlaps(rect, other, 4))) continue;
      let crossings = 0;
      for (const [otherId, other] of routes) {
        if (otherId === edge.id) continue;
        for (const q of other.samples) if (q.x > rect.x && q.x < rect.x + rect.w && q.y > rect.y && q.y < rect.y + rect.h) crossings++;
      }
      if (crossings < fewest) {
        fewest = crossings;
        label = p;
        if (crossings === 0) break;
      }
    }
    placed.push({ x: label.x - width / 2, y: label.y - LABEL_HEIGHT / 2, w: width, h: LABEL_HEIGHT });
    const segDx = route.end.x - route.start.x;
    const segDy = route.end.y - route.start.y;
    result.set(edge.id, {
      d: route.d,
      startX: route.start.x,
      startY: route.start.y,
      endX: route.end.x,
      endY: route.end.y,
      labelX: label.x,
      labelY: label.y,
      angleDeg: (Math.atan2(segDy, segDx) * 180) / Math.PI,
      kind: route.kind,
      length: polylineLength(route.samples),
      fromSide: route.fromSide,
      toSide: route.toSide,
    });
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
  } = {},
): AdaptiveEdgeGeometry {
  const boxes = new Map<string, NodeBox>();
  for (const node of options.obstacles ?? []) boxes.set(node.id, nodeBox(node));
  boxes.set(fromNode.id, nodeBox(fromNode));
  boxes.set(toNode.id, nodeBox(toNode));
  const edge = { id: "edge", fromNodeId: fromNode.id, toNodeId: toNode.id, curveStyle: options.curveStyle ?? "auto" };
  return computeEdgeLayout([...boxes.values()], [edge], { layoutPreset: options.layoutPreset }).get("edge")!;
}

export function hasReverseEdge(edge: TeamworkEdge, edges: readonly TeamworkEdge[]): boolean {
  return edges.some(other => other.id !== edge.id && other.fromNodeId === edge.toNodeId && other.toNodeId === edge.fromNodeId);
}
