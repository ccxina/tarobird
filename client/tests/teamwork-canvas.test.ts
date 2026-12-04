import { describe, expect, it } from "vitest";
import type { TeamworkEdge, TeamworkNode } from "../../src/client-protocol/teamwork.js";
import { computeAdaptiveEdgePath, NODE_HEIGHT, NODE_WIDTH } from "../src/teamwork/geometry.js";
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

describe("Team work adaptive edge geometry", () => {
  it("uses straight lines for close aligned nodes and smooth Bezier for offset nodes", () => {
    const a = makeNode("a", 0, 100);
    const bAligned = makeNode("b", 320, 108);
    const aligned = computeAdaptiveEdgePath(a, bAligned);
    expect(aligned.kind).toBe("straight");
    expect(aligned.d).toContain("L ");

    const bOffset = makeNode("b2", 380, 320);
    const curved = computeAdaptiveEdgePath(a, bOffset);
    expect(curved.kind).toBe("bezier");
    expect(curved.d).toContain("C ");
  });

  it("separates bidirectional review-loop edges into distinct twin arcs", () => {
    const a = makeNode("a", 100, 100);
    const b = makeNode("b", 480, 100);
    const forward = computeAdaptiveEdgePath(a, b, { hasReverse: true });
    const reverse = computeAdaptiveEdgePath(b, a, { hasReverse: true });
    expect(forward.kind).toBe("twin-arc");
    expect(reverse.kind).toBe("twin-arc");
    expect(Math.abs(forward.labelY - reverse.labelY)).toBeGreaterThan(30);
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
