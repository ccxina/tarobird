import type { TeamworkEdge, TeamworkEdgeRelation } from "../../../src/client-protocol/teamwork.js";

type RelationEdge = Pick<TeamworkEdge, "id" | "fromNodeId" | "toNodeId" | "relation">;

/** The role an edge plays in the drawn graph. Both runners schedule
 * handoff, broadcast and merge edges the same way; only a review loop
 * differs. So the canvas names an ordinary edge by its connections: an edge
 * into a card with several inputs merges, an edge out of a card with
 * several outputs fans out, and any other edge hands off. Review-loop edges
 * are not counted. */
export function topologyRelation(edge: RelationEdge, edges: readonly RelationEdge[]): TeamworkEdgeRelation {
  if (edge.relation === "review_loop") return "review_loop";
  let incoming = 0;
  let outgoing = 0;
  for (const other of edges) {
    if (other.relation === "review_loop" && other.id !== edge.id) continue;
    if (other.toNodeId === edge.toNodeId) incoming++;
    if (other.fromNodeId === edge.fromNodeId) outgoing++;
  }
  if (incoming > 1) return "merge";
  if (outgoing > 1) return "broadcast";
  return "handoff";
}
