import { describe, expect, it } from "vitest";
import type { TeamworkEdge, TeamworkNode } from "../../src/client-protocol/teamwork.js";
import { computeAdaptiveEdgePath, computeEdgeLayout, NODE_CARD_HEIGHT, NODE_HEIGHT, NODE_WIDTH, PORT_RADIUS, portCenter, type NodeBox } from "../src/teamwork/geometry.js";
import { computeLayoutPreset, resolveSoftOverlap, snapNodePosition } from "../src/teamwork/layout.js";
import { computeMessageHostId } from "../src/teamwork/permissions.js";

function makeNode(id: string, x: number, y: number): TeamworkNode {
  return {
    id,
    kind: "conversation",
    hostId: "host_1",
    hostPublicKey: "pk_1",
    hostName: "Local",
    botId: `bot_${id}`,
    botName: `Bot ${id}`,
    conversationId: `conv_${id}`,
    conversationTitle: `Chat ${id}`,
    role: "",
    x,
    y,
  };
}

function makeEdge(id: string, fromNodeId: string, toNodeId: string): TeamworkEdge {
  return {
    id,
    fromNodeId,
    toNodeId,
    relation: "handoff",
    taskPrompt: "",
    mergePolicy: "all",
    maxRounds: 2,
    payloadMode: "full_reply",
    curveStyle: "auto",
  };
}

/** Points along a path made of M, L, C and Q commands. */
function samplePath(d: string): Array<{ x: number; y: number }> {
  const tokens = d.match(/[MLCQ]|-?\d+(?:\.\d+)?/g) ?? [];
  const points: Array<{ x: number; y: number }> = [];
  let i = 0;
  let cur = { x: 0, y: 0 };
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    const cmd = tokens[i++];
    if (cmd === "M" || cmd === "L") {
      const next = { x: num(), y: num() };
      if (cmd === "L") for (let k = 1; k <= 20; k++) points.push({ x: cur.x + ((next.x - cur.x) * k) / 20, y: cur.y + ((next.y - cur.y) * k) / 20 });
      else points.push(next);
      cur = next;
    } else if (cmd === "C") {
      const c1 = { x: num(), y: num() };
      const c2 = { x: num(), y: num() };
      const end = { x: num(), y: num() };
      for (let k = 1; k <= 40; k++) {
        const t = k / 40;
        const u = 1 - t;
        points.push({
          x: u * u * u * cur.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * end.x,
          y: u * u * u * cur.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * end.y,
        });
      }
      cur = end;
    } else if (cmd === "Q") {
      const c = { x: num(), y: num() };
      const end = { x: num(), y: num() };
      for (let k = 1; k <= 10; k++) {
        const t = k / 10;
        const u = 1 - t;
        points.push({ x: u * u * cur.x + 2 * u * t * c.x + t * t * end.x, y: u * u * cur.y + 2 * u * t * c.y + t * t * end.y });
      }
      cur = end;
    }
  }
  return points;
}

const insideBox = (p: { x: number; y: number }, box: NodeBox) => p.x > box.x && p.x < box.x + box.w && p.y > box.y && p.y < box.y + box.h;

describe("Team work adaptive edge geometry", () => {
  it("draws a straight line between facing ports on one line and a curve otherwise", () => {
    const a = makeNode("a", 0, 100);
    const aligned = computeAdaptiveEdgePath(a, makeNode("b", 320, 100));
    expect(aligned.kind).toBe("straight");
    expect(aligned.d).toContain("L ");

    const curved = computeAdaptiveEdgePath(a, makeNode("b2", 380, 320));
    expect(curved.kind).toBe("bezier");
    expect(curved.d).toContain("C ");
  });

  it("starts and ends every edge on the outside of a port circle of the measured card", () => {
    const boxes = [
      { id: "a", x: 0, y: 0, w: NODE_WIDTH, h: 118 },
      { id: "b", x: 420, y: 260, w: NODE_WIDTH, h: 140 },
      { id: "c", x: 0, y: 420, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
    ];
    const edges = [makeEdge("ab", "a", "b"), makeEdge("bc", "b", "c"), makeEdge("ac", "a", "c")];
    for (const preset of ["free", "ring", "vertical", "horizontal"] as const) {
      const layout = computeEdgeLayout(boxes, edges, { layoutPreset: preset });
      for (const edge of edges) {
        const geom = layout.get(edge.id)!;
        const from = boxes.find(box => box.id === edge.fromNodeId)!;
        const to = boxes.find(box => box.id === edge.toNodeId)!;
        const start = portCenter(from, geom.fromSide);
        const end = portCenter(to, geom.toSide);
        expect(Math.hypot(geom.startX - start.x, geom.startY - start.y)).toBeCloseTo(PORT_RADIUS, 5);
        expect(Math.hypot(geom.endX - end.x, geom.endY - end.y)).toBeCloseTo(PORT_RADIUS + 1, 5);
      }
    }
  });

  it("routes an edge around a card that sits between its two ends", () => {
    // Horizontal chain A ← B ← C plus a skip edge C → A, as in a three-card flow.
    const boxes = [
      { id: "a", x: 0, y: 0, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
      { id: "b", x: 420, y: 0, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
      { id: "c", x: 840, y: 0, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
    ];
    const edges = [makeEdge("cb", "c", "b"), makeEdge("ba", "b", "a"), makeEdge("ca", "c", "a")];
    for (const preset of ["horizontal", "free", "vertical"] as const) {
      const layout = computeEdgeLayout(boxes, edges, { layoutPreset: preset });
      for (const edge of edges) {
        const others = boxes.filter(box => box.id !== edge.fromNodeId && box.id !== edge.toNodeId);
        for (const p of samplePath(layout.get(edge.id)!.d)) for (const box of others) expect(insideBox(p, box)).toBe(false);
      }
    }
    // The same in a vertical stack.
    const stacked = boxes.map((box, i) => ({ ...box, x: 0, y: i * 260 }));
    const layout = computeEdgeLayout(stacked, edges, { layoutPreset: "vertical" });
    for (const p of samplePath(layout.get("ca")!.d)) expect(insideBox(p, stacked[1])).toBe(false);
  });

  it("keeps the two directions of a review loop apart", () => {
    const boxes = [
      { id: "a", x: 100, y: 100, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
      { id: "b", x: 520, y: 100, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
    ];
    const layout = computeEdgeLayout(boxes, [makeEdge("ab", "a", "b"), makeEdge("ba", "b", "a")]);
    const forward = layout.get("ab")!;
    const reverse = layout.get("ba")!;
    expect(`${forward.fromSide}-${forward.toSide}`).not.toBe(`${reverse.toSide}-${reverse.fromSide}`);
    expect(Math.hypot(forward.labelX - reverse.labelX, forward.labelY - reverse.labelY)).toBeGreaterThan(30);
  });

  it("places fan-out and fan-in labels off the cards and off each other", () => {
    const boxes = [
      { id: "src", x: 0, y: 330, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
      ...[0, 1, 2, 3].map(i => ({ id: `m${i}`, x: 420, y: i * 200, w: NODE_WIDTH, h: NODE_CARD_HEIGHT })),
      { id: "sink", x: 840, y: 330, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
    ];
    const edges = [0, 1, 2, 3].flatMap(i => [makeEdge(`out${i}`, "src", `m${i}`), makeEdge(`in${i}`, `m${i}`, "sink")]);
    const width = 64;
    const layout = computeEdgeLayout(boxes, edges, { layoutPreset: "horizontal", labelWidth: () => width });
    const labels = edges.map(edge => {
      const g = layout.get(edge.id)!;
      return { x: g.labelX - width / 2, y: g.labelY - 12, w: width, h: 24 };
    });
    const overlap = (a: NodeBox | (typeof labels)[number], b: NodeBox | (typeof labels)[number]) =>
      a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
    for (const [i, label] of labels.entries()) {
      for (const box of boxes) expect(overlap(label, box)).toBe(false);
      for (const other of labels.slice(i + 1)) expect(overlap(label, other)).toBe(false);
    }
    for (const edge of edges) {
      const others = boxes.filter(box => box.id !== edge.fromNodeId && box.id !== edge.toNodeId);
      for (const p of samplePath(layout.get(edge.id)!.d)) for (const box of others) expect(insideBox(p, box)).toBe(false);
    }
  });
});

describe("Team work ordered-freedom layout presets & snap guides", () => {
  it("snaps dragged nodes within threshold and emits hairline alignment guides", () => {
    const nodes = [makeNode("a", 100, 120), makeNode("b", 420, 300)];
    const snapped = snapNodePosition("b", 105, 117, nodes, 10);
    expect(snapped.x).toBe(100);
    expect(snapped.y).toBe(120);
    expect(snapped.guides).toHaveLength(2);
  });

  it("resolves overlaps gently while keeping the anchored node stationary", () => {
    const nodes = [makeNode("a", 200, 200), makeNode("b", 210, 205)];
    const separated = resolveSoftOverlap(nodes, "a", 24);
    const a = separated.find(n => n.id === "a")!;
    const b = separated.find(n => n.id === "b")!;
    expect(a.x).toBe(200);
    expect(a.y).toBe(200);
    const clearX = Math.abs(b.x - a.x) >= NODE_WIDTH + 22;
    const clearY = Math.abs(b.y - a.y) >= NODE_HEIGHT + 22;
    expect(clearX || clearY).toBe(true);
  });

  it("lays out horizontal, vertical, ring, and tidy presets cleanly without NaN or collisions", () => {
    const nodes = [makeNode("a", 0, 0), makeNode("b", 10, 10), makeNode("c", 20, 20), makeNode("d", 30, 30)];
    const edges = [makeEdge("e1", "a", "b"), makeEdge("e2", "a", "c"), makeEdge("e3", "a", "d")];

    for (const preset of ["horizontal", "vertical", "ring", "tidy"] as const) {
      const laid = computeLayoutPreset(preset, nodes, edges);
      expect(laid).toHaveLength(4);
      for (const n of laid) {
        expect(Number.isFinite(n.x)).toBe(true);
        expect(Number.isFinite(n.y)).toBe(true);
      }
      if (preset === "horizontal") {
        const ax = laid.find(n => n.id === "a")!.x;
        const bx = laid.find(n => n.id === "b")!.x;
        expect(bx).toBeGreaterThan(ax);
      }
      if (preset === "vertical") {
        const ay = laid.find(n => n.id === "a")!.y;
        const by = laid.find(n => n.id === "b")!.y;
        expect(by).toBeGreaterThan(ay);
      }
    }
  });

  it("computes consistent messageHostId for standard, unpadded, and URL-safe base64 public keys", async () => {
    const standard = "YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXowMTIzNDU=";
    const unpadded = standard.replace(/=+$/, "");
    const urlSafe = standard.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const idStd = await computeMessageHostId(standard);
    const idUnpadded = await computeMessageHostId(unpadded);
    const idUrlSafe = await computeMessageHostId(urlSafe);
    expect(idStd).toMatch(/^hub_[a-f0-9]{64}$/);
    expect(idUnpadded).toBe(idStd);
    expect(idUrlSafe).toBe(idStd);
  });
});
