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

  it("runs the last stretch into a port straight, so the arrowhead lies along the line", () => {
    const inward = { top: { x: 0, y: 1 }, right: { x: -1, y: 0 }, bottom: { x: 0, y: -1 }, left: { x: 1, y: 0 } } as const;
    // Angle between the port's direction and the line over its last 16px,
    // about the length of an arrowhead.
    const endAngle = (points: Array<{ x: number; y: number }>, side: keyof typeof inward, outgoing: boolean) => {
      const path = outgoing ? [...points].reverse() : points;
      const end = path[path.length - 1]!;
      let i = path.length - 2;
      while (i > 0 && Math.hypot(end.x - path[i]!.x, end.y - path[i]!.y) < 16) i--;
      const dx = end.x - path[i]!.x;
      const dy = end.y - path[i]!.y;
      const n = outgoing ? { x: -inward[side].x, y: -inward[side].y } : inward[side];
      // An outgoing line is walked backwards, so it runs into the card.
      const dot = ((outgoing ? -dx : dx) * n.x + (outgoing ? -dy : dy) * n.y) / Math.hypot(dx, dy);
      return (Math.acos(Math.min(1, Math.max(-1, dot))) * 180) / Math.PI;
    };
    const h = 113;
    const layouts = [
      // Two cards stacked, joined both ways.
      { boxes: [{ id: "b", x: 0, y: 0, w: NODE_WIDTH, h }, { id: "c", x: 0, y: 260, w: NODE_WIDTH, h }], others: [makeEdge("bc", "b", "c")] },
      // Two inputs join B, B hands off to C below it, and C loops back.
      {
        boxes: [
          { id: "a", x: 0, y: 0, w: NODE_WIDTH, h },
          { id: "d", x: 440, y: 0, w: NODE_WIDTH, h },
          { id: "b", x: 0, y: 260, w: NODE_WIDTH, h },
          { id: "c", x: 0, y: 520, w: NODE_WIDTH, h },
        ],
        others: [makeEdge("ab", "a", "b"), makeEdge("db", "d", "b"), makeEdge("bc", "b", "c")],
      },
    ];
    for (const { boxes, others } of layouts) {
      const loop = { ...makeEdge("cb", "c", "b"), relation: "review_loop" as const };
      const geom = computeEdgeLayout(boxes, [...others, loop]).get("cb")!;
      expect(geom.kind).toBe("bezier");
      const points = [{ x: geom.startX, y: geom.startY }, ...samplePath(geom.d)];
      expect(endAngle(points, geom.toSide, false), `${geom.fromSide}→${geom.toSide} end`).toBeLessThan(12);
      expect(endAngle(points, geom.fromSide, true), `${geom.fromSide}→${geom.toSide} start`).toBeLessThan(12);
      for (const p of points) for (const box of boxes) expect(insideBox(p, box)).toBe(false);
    }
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

  it("uses the sides chosen for an edge's ends in every line style", () => {
    // Two inputs join B, B hands off to C below it, and C loops back to B.
    const boxes = [
      { id: "a", x: 0, y: 0, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
      { id: "d", x: 440, y: 0, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
      { id: "b", x: 0, y: 260, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
      { id: "c", x: 0, y: 520, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
    ];
    for (const curveStyle of ["auto", "straight", "bezier", "step"] as const) {
      const loop = { ...makeEdge("cb", "c", "b"), relation: "review_loop" as const, curveStyle };
      const others = [makeEdge("ab", "a", "b"), makeEdge("db", "d", "b"), makeEdge("bc", "b", "c")];
      for (const [fromPort, toPort] of [["left", "left"], ["right", "right"], ["left", undefined], [undefined, "right"]] as const) {
        const edge = { ...loop, ...(fromPort ? { fromPort } : {}), ...(toPort ? { toPort } : {}) };
        const geom = computeEdgeLayout(boxes, [...others, edge]).get("cb")!;
        if (fromPort) expect(geom.fromSide, `${curveStyle} ${fromPort}→${toPort}`).toBe(fromPort);
        if (toPort) expect(geom.toSide, `${curveStyle} ${fromPort}→${toPort}`).toBe(toPort);
        const start = portCenter(boxes[3]!, geom.fromSide);
        const end = portCenter(boxes[2]!, geom.toSide);
        expect(Math.hypot(geom.startX - start.x, geom.startY - start.y)).toBeCloseTo(PORT_RADIUS, 5);
        expect(Math.hypot(geom.endX - end.x, geom.endY - end.y)).toBeCloseTo(PORT_RADIUS + 1, 5);
      }
    }
    // A chosen side still goes round a card in the way.
    const blocked = [...boxes, { id: "mid", x: -300, y: 300, w: NODE_WIDTH, h: 300 }];
    const around = computeEdgeLayout(blocked, [{ ...makeEdge("cb", "c", "b"), fromPort: "left", toPort: "left" }]).get("cb")!;
    expect([around.fromSide, around.toSide]).toEqual(["left", "left"]);
    for (const p of samplePath(around.d)) expect(insideBox(p, blocked[4]!)).toBe(false);
  });

  it("parts the two directions between the same cards whatever order they are stored in", () => {
    // Both directions must go round the left side: a card sits between the two
    // and another one next to B's right port.
    const boxes = [
      { id: "a", x: 0, y: 0, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
      { id: "b", x: 0, y: 320, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
      { id: "mid", x: 0, y: 158, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
      { id: "side", x: 302, y: 320, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
    ];
    const ab = makeEdge("ab", "a", "b");
    const ba = { ...makeEdge("ba", "b", "a"), relation: "review_loop" as const };
    const first = computeEdgeLayout(boxes, [ab, ba]);
    const swapped = computeEdgeLayout(boxes, [ba, ab]);
    for (const id of ["ab", "ba"]) expect(swapped.get(id)!.d).toBe(first.get(id)!.d);
    // Away from the shared ports, the two lines keep at least 16px apart.
    const middle = (d: string) => {
      const points = samplePath(d);
      return points.slice(Math.floor(points.length * 0.2), Math.ceil(points.length * 0.8));
    };
    const forward = middle(first.get("ab")!.d);
    const back = middle(first.get("ba")!.d);
    const gap = Math.min(...forward.map(p => Math.min(...back.map(q => Math.hypot(p.x - q.x, p.y - q.y)))));
    expect(gap).toBeGreaterThan(16);
    for (const id of ["ab", "ba"]) for (const p of samplePath(first.get(id)!.d)) for (const box of boxes.slice(2)) expect(insideBox(p, box)).toBe(false);
  });

  it("finds a way past cards packed closely together", () => {
    // Fixed pseudo-random canvases of six cards, some only 4px apart, with
    // fourteen edges each; the drawn paths, corners included, cross no card.
    let seed = 7;
    const random = () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let canvases = 0;
    while (canvases < 60) {
      const boxes: NodeBox[] = [];
      for (let tries = 0; boxes.length < 6 && tries < 5000; tries++) {
        const box = { id: `n${boxes.length}`, x: Math.round(random() * 700), y: Math.round(random() * 500), w: NODE_WIDTH, h: NODE_CARD_HEIGHT };
        if (boxes.every(o => box.x > o.x + o.w + 4 || box.x + box.w + 4 < o.x || box.y > o.y + o.h + 4 || box.y + box.h + 4 < o.y)) boxes.push(box);
      }
      if (boxes.length < 6) continue;
      canvases++;
      const edges: TeamworkEdge[] = [];
      for (let k = 0; k < 14; k++) {
        const a = Math.floor(random() * 6);
        const b = Math.floor(random() * 6);
        if (a !== b) edges.push(makeEdge(`e${k}`, `n${a}`, `n${b}`));
      }
      const layout = computeEdgeLayout(boxes, edges);
      for (const edge of edges) {
        const others = boxes.filter(box => box.id !== edge.fromNodeId && box.id !== edge.toNodeId);
        for (const p of samplePath(layout.get(edge.id)!.d)) for (const box of others) expect(insideBox(p, box), `${edge.id} over ${box.id}`).toBe(false);
      }
    }
  });

  it("lays out cards placed very far apart without stalling", () => {
    const boxes = [
      { id: "a", x: -1e300, y: 0, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
      { id: "b", x: 1e300, y: 0, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
      { id: "c", x: 0, y: -1e300, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
    ];
    const edges = [makeEdge("ab", "a", "b"), { ...makeEdge("ba", "b", "a"), curveStyle: "straight" as const }, { ...makeEdge("ac", "a", "c"), curveStyle: "step" as const }];
    const started = performance.now();
    const layout = computeEdgeLayout(boxes, edges);
    expect(performance.now() - started).toBeLessThan(500);
    for (const edge of edges) expect(layout.get(edge.id)?.d).toMatch(/^M /);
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

  describe("a curve between facing ports bows out in one arc", () => {
    const curve = (d: string) => {
      const [sx, sy, c1x, c1y, c2x, c2y, ex, ey] = (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
      expect(d).toMatch(/^M [-\d.]+ [-\d.]+ C /);
      return { start: { x: sx, y: sy }, c1: { x: c1x, y: c1y }, c2: { x: c2x, y: c2y }, end: { x: ex, y: ey } };
    };
    /** The curve turns one way all along: it never bends back the other way. */
    const turnsOneWay = (d: string) => {
      const points = samplePath(d);
      const turns = new Set<number>();
      for (let i = 2; i < points.length; i++) {
        const [a, b, c] = [points[i - 2], points[i - 1], points[i]];
        const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
        if (Math.abs(cross) > 1e-3) turns.add(Math.sign(cross));
      }
      return turns.size === 1;
    };

    it("leaves its port straight and enters the target at an angle, without swinging past the target port", () => {
      // Two cards close to the left of the card they join, as in a fan-in.
      const boxes = [
        { id: "a", x: 0, y: 0, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
        { id: "b", x: 0, y: 320, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
        { id: "sink", x: NODE_WIDTH + 56, y: 160, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
      ];
      const layout = computeEdgeLayout(boxes, [makeEdge("a", "a", "sink"), makeEdge("b", "b", "sink")], { layoutPreset: "horizontal" });
      for (const id of ["a", "b"]) {
        const geom = layout.get(id)!;
        expect([geom.fromSide, geom.toSide, geom.kind, geom.arcEnd]).toEqual(["right", "left", "bezier", "end"]);
        const { start, c1, c2, end } = curve(geom.d);
        expect(c1.y).toBeCloseTo(start.y, 5);
        expect(Math.abs(c2.y - end.y)).toBeGreaterThan(20);
        expect(turnsOneWay(geom.d)).toBe(true);
        for (const p of samplePath(geom.d)) expect(p.x).toBeLessThanOrEqual(end.x + 0.5);
      }
    });

    it("spreads fan-out branches from the source port and enters each card straight", () => {
      const boxes = [
        { id: "src", x: 0, y: 200, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
        { id: "up", x: 420, y: 0, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
        { id: "down", x: 420, y: 400, w: NODE_WIDTH, h: NODE_CARD_HEIGHT },
      ];
      const layout = computeEdgeLayout(boxes, [makeEdge("up", "src", "up"), makeEdge("down", "src", "down")], { layoutPreset: "horizontal" });
      for (const id of ["up", "down"]) {
        const geom = layout.get(id)!;
        expect([geom.fromSide, geom.toSide, geom.arcEnd]).toEqual(["right", "left", "start"]);
        const { start, c1, c2, end } = curve(geom.d);
        expect(c2.y).toBeCloseTo(end.y, 5);
        expect(Math.abs(c1.y - start.y)).toBeGreaterThan(20);
        expect(turnsOneWay(geom.d)).toBe(true);
        for (const p of samplePath(geom.d)) expect(p.x).toBeGreaterThanOrEqual(start.x - 0.5);
      }
    });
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
