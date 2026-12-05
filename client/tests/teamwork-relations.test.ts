import { describe, expect, it } from "vitest";
import type { TeamworkEdge } from "../../src/client-protocol/teamwork.js";
import { topologyRelation } from "../../src/client-protocol/teamwork-relations.js";

const edge = (id: string, fromNodeId: string, toNodeId: string, relation: TeamworkEdge["relation"] = "handoff") => ({ id, fromNodeId, toNodeId, relation });

describe("Team work edge relation labels", () => {
  it("names every branch of a fan-out the same way, whatever was saved, and every input of a fan-in as a merge", () => {
    // Saved in connection order: the first branch was stored as a handoff.
    const edges = [
      edge("e0", "src", "m0", "handoff"),
      edge("e1", "src", "m1", "broadcast"),
      edge("e2", "src", "m2", "broadcast"),
      edge("j0", "m0", "sink", "handoff"),
      edge("j1", "m1", "sink", "merge"),
      edge("j2", "m2", "sink", "merge"),
    ];
    expect(edges.slice(0, 3).map(e => topologyRelation(e, edges))).toEqual(["broadcast", "broadcast", "broadcast"]);
    expect(edges.slice(3).map(e => topologyRelation(e, edges))).toEqual(["merge", "merge", "merge"]);
  });

  it("prefers merge for an edge that both leaves a fan-out and enters a fan-in, and hands off on a plain chain", () => {
    const edges = [edge("a", "s", "x"), edge("b", "s", "y"), edge("c", "z", "y")];
    expect(topologyRelation(edges[0], edges)).toBe("broadcast");
    expect(topologyRelation(edges[1], edges)).toBe("merge");
    const chain = [edge("p", "a", "b", "broadcast"), edge("q", "b", "c", "merge")];
    expect(chain.map(e => topologyRelation(e, chain))).toEqual(["handoff", "handoff"]);
  });

  it("keeps review loops and leaves them out of the counts", () => {
    const edges = [edge("f", "a", "b"), edge("r", "b", "a", "review_loop"), edge("g", "c", "a")];
    expect(topologyRelation(edges[1], edges)).toBe("review_loop");
    expect(topologyRelation(edges[0], edges)).toBe("handoff");
    expect(topologyRelation(edges[2], edges)).toBe("handoff");
  });
});
