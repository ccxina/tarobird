import type { TeamworkCurveStyle, TeamworkEdge, TeamworkLayoutPreset, TeamworkNode } from "../../../src/client-protocol/teamwork.js";

export const NODE_WIDTH = 256;
export const NODE_HEIGHT = 152;

export interface Point {
  x: number;
  y: number;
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
}

function centerOf(node: Pick<TeamworkNode, "x" | "y">): Point {
  return { x: node.x + NODE_WIDTH / 2, y: node.y + NODE_HEIGHT / 2 };
}

/** Intersect ray from rectangle center toward target point with the node boundary. */
function boundaryPoint(center: Point, target: Point, pad = 4): Point {
  const dx = target.x - center.x;
  const dy = target.y - center.y;
  if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) {
    return { x: center.x + NODE_WIDTH / 2 + pad, y: center.y };
  }
  const halfW = NODE_WIDTH / 2 + pad;
  const halfH = NODE_HEIGHT / 2 + pad;
  const scaleX = Math.abs(dx) > 0.001 ? halfW / Math.abs(dx) : Infinity;
  const scaleY = Math.abs(dy) > 0.001 ? halfH / Math.abs(dy) : Infinity;
  const t = Math.min(scaleX, scaleY);
  return { x: center.x + dx * t, y: center.y + dy * t };
}

function cardinalAnchor(
  fromCenter: Point,
  toCenter: Point,
  side: "source" | "target",
  preferVertical: boolean,
): { point: Point; nx: number; ny: number } {
  const dx = toCenter.x - fromCenter.x;
  const dy = toCenter.y - fromCenter.y;
  const pad = 4;
  const horizontal = preferVertical ? Math.abs(dx) > Math.abs(dy) * 1.45 : Math.abs(dx) >= Math.abs(dy) * 0.72;
  const base = side === "source" ? fromCenter : toCenter;
  if (horizontal) {
    const dir = dx >= 0 ? 1 : -1;
    const sign = side === "source" ? dir : -dir;
    return { point: { x: base.x + sign * (NODE_WIDTH / 2 + pad), y: base.y }, nx: sign, ny: 0 };
  }
  const dir = dy >= 0 ? 1 : -1;
  const sign = side === "source" ? dir : -dir;
  return { point: { x: base.x, y: base.y + sign * (NODE_HEIGHT / 2 + pad) }, nx: 0, ny: sign };
}

function cubicPoint(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  return {
    x: uu * u * p0.x + 3 * uu * t * p1.x + 3 * u * tt * p2.x + tt * t * p3.x,
    y: uu * u * p0.y + 3 * uu * t * p1.y + 3 * u * tt * p2.y + tt * t * p3.y,
  };
}

function quadPoint(p0: Point, p1: Point, p2: Point, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x,
    y: u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y,
  };
}

function hasMidpointObstacle(a: Point, b: Point, obstacles: readonly Pick<TeamworkNode, "id" | "x" | "y">[]): boolean {
  const midX = (a.x + b.x) / 2;
  const midY = (a.y + b.y) / 2;
  for (const node of obstacles) {
    if (
      midX >= node.x - 18 &&
      midX <= node.x + NODE_WIDTH + 18 &&
      midY >= node.y - 18 &&
      midY <= node.y + NODE_HEIGHT + 18
    ) {
      return true;
    }
  }
  return false;
}

/** Computes intelligent, adaptive edge geometry based on node distance, alignment,
 * layout preset, obstacle proximity, and bidirectional pairs. */
export function computeAdaptiveEdgePath(
  fromNode: Pick<TeamworkNode, "id" | "x" | "y">,
  toNode: Pick<TeamworkNode, "id" | "x" | "y">,
  options: {
    curveStyle?: TeamworkCurveStyle;
    layoutPreset?: TeamworkLayoutPreset;
    hasReverse?: boolean;
    obstacles?: readonly Pick<TeamworkNode, "id" | "x" | "y">[];
  } = {},
): AdaptiveEdgeGeometry {
  const curveStyle = options.curveStyle ?? "auto";
  const layoutPreset = options.layoutPreset ?? "free";
  const hasReverse = options.hasReverse === true;
  const obstacles = (options.obstacles ?? []).filter(n => n.id !== fromNode.id && n.id !== toNode.id);

  const c1 = centerOf(fromNode);
  const c2 = centerOf(toNode);
  const dx = c2.x - c1.x;
  const dy = c2.y - c1.y;
  const centerDist = Math.hypot(dx, dy) || 1;
  const ux = dx / centerDist;
  const uy = dy / centerDist;
  // Left normal vector for consistent twin-arc separation
  const px = -uy;
  const py = ux;

  // Radial anchors look dramatically cleaner in Ring layouts or twin arcs.
  const useRadial = layoutPreset === "ring" || hasReverse;
  let start: Point;
  let end: Point;
  let startNormal: Point;
  let endNormal: Point;

  if (useRadial) {
    start = boundaryPoint(c1, c2, 5);
    end = boundaryPoint(c2, c1, 7);
    startNormal = { x: ux, y: uy };
    endNormal = { x: -ux, y: -uy };
  } else {
    const preferVertical = layoutPreset === "vertical";
    const s = cardinalAnchor(c1, c2, "source", preferVertical);
    const e = cardinalAnchor(c1, c2, "target", preferVertical);
    start = s.point;
    end = e.point;
    startNormal = { x: s.nx, y: s.ny };
    endNormal = { x: e.nx, y: e.ny };
  }

  const segDx = end.x - start.x;
  const segDy = end.y - start.y;
  const length = Math.hypot(segDx, segDy) || 1;
  const angleDeg = (Math.atan2(segDy, segDx) * 180) / Math.PI;

  // 1. Bidirectional review loop / twin edges: smoothly separated symmetrical arcs.
  if (hasReverse && curveStyle !== "straight") {
    const bow = Math.min(86, Math.max(36, length * 0.22));
    const offsetStart = { x: start.x + px * 8, y: start.y + py * 8 };
    const offsetEnd = { x: end.x + px * 8, y: end.y + py * 8 };
    const ctrl = {
      x: (offsetStart.x + offsetEnd.x) / 2 + px * bow,
      y: (offsetStart.y + offsetEnd.y) / 2 + py * bow,
    };
    const mid = quadPoint(offsetStart, ctrl, offsetEnd, 0.5);
    return {
      d: `M ${offsetStart.x.toFixed(1)} ${offsetStart.y.toFixed(1)} Q ${ctrl.x.toFixed(1)} ${ctrl.y.toFixed(1)} ${offsetEnd.x.toFixed(1)} ${offsetEnd.y.toFixed(1)}`,
      startX: offsetStart.x,
      startY: offsetStart.y,
      endX: offsetEnd.x,
      endY: offsetEnd.y,
      labelX: mid.x,
      labelY: mid.y,
      angleDeg,
      kind: "twin-arc",
      length,
    };
  }

  // 2. Explicit smooth orthogonal step path.
  if (curveStyle === "step") {
    const horizontal = Math.abs(segDx) >= Math.abs(segDy);
    const r = Math.min(18, Math.abs(segDx) / 3, Math.abs(segDy) / 3);
    if (r < 2) {
      return {
        d: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} L ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
        startX: start.x,
        startY: start.y,
        endX: end.x,
        endY: end.y,
        labelX: (start.x + end.x) / 2,
        labelY: (start.y + end.y) / 2,
        angleDeg,
        kind: "straight",
        length,
      };
    }
    const midX = (start.x + end.x) / 2;
    const midY = (start.y + end.y) / 2;
    const sx = segDx >= 0 ? 1 : -1;
    const sy = segDy >= 0 ? 1 : -1;
    const d = horizontal
      ? `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} L ${(midX - sx * r).toFixed(1)} ${start.y.toFixed(1)} Q ${midX.toFixed(1)} ${start.y.toFixed(1)} ${midX.toFixed(1)} ${(start.y + sy * r).toFixed(1)} L ${midX.toFixed(1)} ${(end.y - sy * r).toFixed(1)} Q ${midX.toFixed(1)} ${end.y.toFixed(1)} ${(midX + sx * r).toFixed(1)} ${end.y.toFixed(1)} L ${end.x.toFixed(1)} ${end.y.toFixed(1)}`
      : `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} L ${start.x.toFixed(1)} ${(midY - sy * r).toFixed(1)} Q ${start.x.toFixed(1)} ${midY.toFixed(1)} ${(start.x + sx * r).toFixed(1)} ${midY.toFixed(1)} L ${(end.x - sx * r).toFixed(1)} ${midY.toFixed(1)} Q ${end.x.toFixed(1)} ${midY.toFixed(1)} ${end.x.toFixed(1)} ${(midY + sy * r).toFixed(1)} L ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
    return {
      d,
      startX: start.x,
      startY: start.y,
      endX: end.x,
      endY: end.y,
      labelX: midX,
      labelY: midY,
      angleDeg,
      kind: "step",
      length,
    };
  }

  // 3. Adaptive straight line when nodes are closely aligned and unobstructed.
  const alignedHorizontally = Math.abs(dy) <= 22;
  const alignedVertically = Math.abs(dx) <= 26;
  const obstacleNear = hasMidpointObstacle(start, end, obstacles);
  const autoStraight =
    curveStyle === "straight" ||
    (curveStyle === "auto" && !obstacleNear && (alignedHorizontally || alignedVertically) && length < 380);

  if (autoStraight) {
    return {
      d: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} L ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
      startX: start.x,
      startY: start.y,
      endX: end.x,
      endY: end.y,
      labelX: (start.x + end.x) / 2,
      labelY: (start.y + end.y) / 2,
      angleDeg,
      kind: "straight",
      length,
    };
  }

  // 4. Smooth cubic Bezier with distance-adaptive tension and subtle obstacle clearance.
  const tension = Math.min(170, Math.max(46, length * 0.36));
  const lift = obstacleNear ? Math.min(110, Math.max(54, length * 0.2)) : layoutPreset === "ring" ? Math.min(48, length * 0.12) : 0;
  const cp1: Point = {
    x: start.x + startNormal.x * tension + px * lift,
    y: start.y + startNormal.y * tension + py * lift,
  };
  const cp2: Point = {
    x: end.x + endNormal.x * tension + px * lift,
    y: end.y + endNormal.y * tension + py * lift,
  };
  const mid = cubicPoint(start, cp1, cp2, end, 0.5);
  return {
    d: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} C ${cp1.x.toFixed(1)} ${cp1.y.toFixed(1)}, ${cp2.x.toFixed(1)} ${cp2.y.toFixed(1)}, ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
    startX: start.x,
    startY: start.y,
    endX: end.x,
    endY: end.y,
    labelX: mid.x,
    labelY: mid.y,
    angleDeg,
    kind: "bezier",
    length,
  };
}

export function hasReverseEdge(edge: TeamworkEdge, edges: readonly TeamworkEdge[]): boolean {
  return edges.some(other => other.id !== edge.id && other.fromNodeId === edge.toNodeId && other.toNodeId === edge.fromNodeId);
}
