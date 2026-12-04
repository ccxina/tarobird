import type { TeamworkEdge, TeamworkLayoutPreset, TeamworkNode } from "../../../src/client-protocol/teamwork.js";
import { NODE_HEIGHT, NODE_WIDTH } from "./geometry.js";

export interface AlignmentGuide {
  axis: "x" | "y";
  value: number;
  from: number;
  to: number;
}

/** Magnetic snap guides during free dragging ("乱中整齐"). */
export function snapNodePosition(
  draggedId: string,
  rawX: number,
  rawY: number,
  nodes: readonly TeamworkNode[],
  threshold = 10,
): { x: number; y: number; guides: AlignmentGuide[] } {
  let x = rawX;
  let y = rawY;
  let bestDx = threshold + 1;
  let bestDy = threshold + 1;
  let guideX: AlignmentGuide | undefined;
  let guideY: AlignmentGuide | undefined;

  const dragCenterX = rawX + NODE_WIDTH / 2;
  const dragRight = rawX + NODE_WIDTH;
  const dragCenterY = rawY + NODE_HEIGHT / 2;
  const dragBottom = rawY + NODE_HEIGHT;

  for (const other of nodes) {
    if (other.id === draggedId) continue;
    const otherCenterX = other.x + NODE_WIDTH / 2;
    const otherRight = other.x + NODE_WIDTH;
    const otherCenterY = other.y + NODE_HEIGHT / 2;
    const otherBottom = other.y + NODE_HEIGHT;

    const xCandidates: Array<{ delta: number; snapped: number; line: number }> = [
      { delta: other.x - rawX, snapped: other.x, line: other.x },
      { delta: otherCenterX - dragCenterX, snapped: otherCenterX - NODE_WIDTH / 2, line: otherCenterX },
      { delta: otherRight - dragRight, snapped: otherRight - NODE_WIDTH, line: otherRight },
    ];
    for (const c of xCandidates) {
      const dist = Math.abs(c.delta);
      if (dist < bestDx) {
        bestDx = dist;
        x = c.snapped;
        guideX = {
          axis: "x",
          value: c.line,
          from: Math.min(rawY, other.y) - 24,
          to: Math.max(dragBottom, otherBottom) + 24,
        };
      }
    }

    const yCandidates: Array<{ delta: number; snapped: number; line: number }> = [
      { delta: other.y - rawY, snapped: other.y, line: other.y },
      { delta: otherCenterY - dragCenterY, snapped: otherCenterY - NODE_HEIGHT / 2, line: otherCenterY },
      { delta: otherBottom - dragBottom, snapped: otherBottom - NODE_HEIGHT, line: otherBottom },
    ];
    for (const c of yCandidates) {
      const dist = Math.abs(c.delta);
      if (dist < bestDy) {
        bestDy = dist;
        y = c.snapped;
        guideY = {
          axis: "y",
          value: c.line,
          from: Math.min(rawX, other.x) - 24,
          to: Math.max(dragRight, otherRight) + 24,
        };
      }
    }
  }

  const guides: AlignmentGuide[] = [];
  if (guideX) guides.push(guideX);
  if (guideY) guides.push(guideY);
  return { x: Math.round(x), y: Math.round(y), guides };
}

/** Gentle repulsion on drop or new-node insertion so cards never pile up on top of each other. */
export function resolveSoftOverlap(
  nodes: readonly TeamworkNode[],
  anchorId?: string,
  padding = 28,
): TeamworkNode[] {
  const result = nodes.map(node => ({ ...node }));
  const minW = NODE_WIDTH + padding;
  const minH = NODE_HEIGHT + padding;

  for (let pass = 0; pass < 12; pass++) {
    let moved = false;
    for (let i = 0; i < result.length; i++) {
      for (let j = i + 1; j < result.length; j++) {
        const a = result[i]!;
        const b = result[j]!;
        const dx = (b.x + NODE_WIDTH / 2) - (a.x + NODE_WIDTH / 2);
        const dy = (b.y + NODE_HEIGHT / 2) - (a.y + NODE_HEIGHT / 2);
        const overlapX = minW - Math.abs(dx);
        const overlapY = minH - Math.abs(dy);
        if (overlapX > 0 && overlapY > 0) {
          moved = true;
          const pushHorizontal = overlapX < overlapY;
          const signX = dx === 0 ? (j % 2 === 0 ? 1 : -1) : Math.sign(dx);
          const signY = dy === 0 ? (j % 2 === 0 ? 1 : -1) : Math.sign(dy);
          const aFixed = a.id === anchorId;
          const bFixed = b.id === anchorId;
          const shareA = aFixed ? 0 : bFixed ? 1 : 0.5;
          const shareB = bFixed ? 0 : aFixed ? 1 : 0.5;
          if (pushHorizontal) {
            a.x -= signX * overlapX * shareA;
            b.x += signX * overlapX * shareB;
          } else {
            a.y -= signY * overlapY * shareA;
            b.y += signY * overlapY * shareB;
          }
        }
      }
    }
    if (!moved) break;
  }

  return result.map(node => ({ ...node, x: Math.round(node.x), y: Math.round(node.y) }));
}

function assignTopologicalLayers(nodes: readonly TeamworkNode[], edges: readonly TeamworkEdge[]): Map<string, number> {
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const node of nodes) {
    inDegree.set(node.id, 0);
    outgoing.set(node.id, []);
  }
  for (const edge of edges) {
    if (!inDegree.has(edge.fromNodeId) || !inDegree.has(edge.toNodeId)) continue;
    // Ignore reverse edges of a review loop when layering so cycles still form crisp columns.
    if (edge.relation === "review_loop" && edges.some(o => o.fromNodeId === edge.toNodeId && o.toNodeId === edge.fromNodeId && o.id < edge.id)) {
      continue;
    }
    outgoing.get(edge.fromNodeId)!.push(edge.toNodeId);
    inDegree.set(edge.toNodeId, (inDegree.get(edge.toNodeId) ?? 0) + 1);
  }

  const layer = new Map<string, number>();
  const queue: string[] = [];
  for (const node of nodes) {
    if ((inDegree.get(node.id) ?? 0) === 0) {
      queue.push(node.id);
      layer.set(node.id, 0);
    }
  }
  if (queue.length === 0 && nodes.length > 0) {
    const first = [...nodes].sort((a, b) => (a.x - b.x) || (a.y - b.y))[0]!;
    queue.push(first.id);
    layer.set(first.id, 0);
  }

  let visited = 0;
  while (queue.length > 0 && visited < nodes.length * 4) {
    const id = queue.shift()!;
    visited++;
    const base = layer.get(id) ?? 0;
    for (const next of outgoing.get(id) ?? []) {
      const nextLayer = Math.max(layer.get(next) ?? 0, base + 1);
      if (nextLayer > nodes.length) continue;
      layer.set(next, nextLayer);
      const rem = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, rem);
      if (rem <= 0) queue.push(next);
    }
  }
  for (const node of nodes) {
    if (!layer.has(node.id)) layer.set(node.id, 0);
  }
  return layer;
}

/** One-click animated layout presets preserving aesthetic balance ("乱中整齐"). */
export function computeLayoutPreset(
  preset: TeamworkLayoutPreset,
  nodes: readonly TeamworkNode[],
  edges: readonly TeamworkEdge[],
): TeamworkNode[] {
  if (nodes.length === 0) return [];
  if (preset === "free") return nodes.map(n => ({ ...n }));

  if (preset === "tidy") {
    // Keep user's organic spatial arrangement, snap softly to a 24px visual rhythm, and separate overlaps.
    const snapped = nodes.map(node => ({
      ...node,
      x: Math.round(node.x / 24) * 24,
      y: Math.round(node.y / 24) * 24,
    }));
    return resolveSoftOverlap(snapped, undefined, 36);
  }

  if (preset === "ring") {
    const centerX = 480;
    const centerY = 310;
    if (nodes.length === 1) {
      return [{ ...nodes[0]!, x: Math.round(centerX - NODE_WIDTH / 2), y: Math.round(centerY - NODE_HEIGHT / 2) }];
    }
    // Check if there is a clear hub node (degree >= 3 and strictly highest) for a roundtable hub-and-ring layout.
    const degree = new Map<string, number>();
    for (const n of nodes) degree.set(n.id, 0);
    for (const e of edges) {
      degree.set(e.fromNodeId, (degree.get(e.fromNodeId) ?? 0) + 1);
      degree.set(e.toNodeId, (degree.get(e.toNodeId) ?? 0) + 1);
    }
    const sortedByDeg = [...nodes].sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0));
    const topDeg = degree.get(sortedByDeg[0]!.id) ?? 0;
    const secondDeg = degree.get(sortedByDeg[1]?.id ?? "") ?? 0;
    const hasHub = nodes.length >= 4 && topDeg >= 3 && topDeg > secondDeg;

    const ringNodes = hasHub ? sortedByDeg.slice(1) : [...nodes];
    const radiusX = Math.max(280, ringNodes.length * 74);
    const radiusY = Math.max(220, ringNodes.length * 58);
    const positioned = new Map<string, { x: number; y: number }>();

    if (hasHub) {
      positioned.set(sortedByDeg[0]!.id, {
        x: Math.round(centerX - NODE_WIDTH / 2),
        y: Math.round(centerY - NODE_HEIGHT / 2),
      });
    }
    ringNodes.forEach((node, index) => {
      const theta = -Math.PI / 2 + (index / ringNodes.length) * Math.PI * 2;
      positioned.set(node.id, {
        x: Math.round(centerX + Math.cos(theta) * radiusX - NODE_WIDTH / 2),
        y: Math.round(centerY + Math.sin(theta) * radiusY - NODE_HEIGHT / 2),
      });
    });

    return nodes.map(node => ({ ...node, ...positioned.get(node.id)! }));
  }

  // Topological layered layout: horizontal or vertical
  const layers = assignTopologicalLayers(nodes, edges);
  const groups = new Map<number, TeamworkNode[]>();
  for (const node of nodes) {
    const l = layers.get(node.id) ?? 0;
    const list = groups.get(l) ?? [];
    list.push(node);
    groups.set(l, list);
  }
  const layerKeys = [...groups.keys()].sort((a, b) => a - b);
  const incoming = new Map<string, string[]>();
  for (const e of edges) {
    const arr = incoming.get(e.toNodeId) ?? [];
    arr.push(e.fromNodeId);
    incoming.set(e.toNodeId, arr);
  }

  const orderIndex = new Map<string, number>();
  const positioned = new Map<string, { x: number; y: number }>();
  const colGap = 168;
  const rowGap = 72;

  for (let li = 0; li < layerKeys.length; li++) {
    const key = layerKeys[li]!;
    const bucket = groups.get(key)!;
    // Barycenter sort against previous layer to minimize edge crossings.
    bucket.sort((a, b) => {
      const aParents = (incoming.get(a.id) ?? []).map(p => orderIndex.get(p)).filter((v): v is number => v !== undefined);
      const bParents = (incoming.get(b.id) ?? []).map(p => orderIndex.get(p)).filter((v): v is number => v !== undefined);
      const aAvg = aParents.length ? aParents.reduce((s, v) => s + v, 0) / aParents.length : a.y;
      const bAvg = bParents.length ? bParents.reduce((s, v) => s + v, 0) / bParents.length : b.y;
      return aAvg - bAvg;
    });
    bucket.forEach((node, idx) => orderIndex.set(node.id, idx));

    if (preset === "horizontal") {
      const totalH = bucket.length * NODE_HEIGHT + (bucket.length - 1) * rowGap;
      const startY = 300 - totalH / 2;
      const x = 96 + li * (NODE_WIDTH + colGap);
      bucket.forEach((node, idx) => {
        positioned.set(node.id, {
          x: Math.round(x),
          y: Math.round(startY + idx * (NODE_HEIGHT + rowGap)),
        });
      });
    } else {
      // Vertical
      const totalW = bucket.length * NODE_WIDTH + (bucket.length - 1) * 68;
      const startX = 480 - totalW / 2;
      const y = 84 + li * (NODE_HEIGHT + 92);
      bucket.forEach((node, idx) => {
        positioned.set(node.id, {
          x: Math.round(startX + idx * (NODE_WIDTH + 68)),
          y: Math.round(y),
        });
      });
    }
  }

  return nodes.map(node => ({ ...node, ...positioned.get(node.id)! }));
}

export function findOpenPositionForNewNode(nodes: readonly TeamworkNode[]): { x: number; y: number } {
  if (nodes.length === 0) return { x: 160, y: 200 };
  const last = nodes[nodes.length - 1]!;
  // Stagger organically in an airy cluster, then anti-overlap will guarantee breathing room.
  const offsetIndex = nodes.length % 4;
  const candidate = {
    x: last.x + (offsetIndex === 0 ? -NODE_WIDTH * 1.1 : NODE_WIDTH + 84),
    y: last.y + (offsetIndex % 2 === 0 ? 48 : -28),
  };
  return { x: Math.max(48, Math.round(candidate.x)), y: Math.max(48, Math.round(candidate.y)) };
}
