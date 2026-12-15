import { teamworkDependencies, type TeamworkWorkflowConfig } from "../../../src/client-protocol/teamwork.js";
import type { NodeBox } from "./geometry.js";
import { computeLayoutPreset } from "./layout.js";

/** Project the desktop graph without changing its saved coordinates, ports or delivery order. */
export function phoneNodeBoxes(
  config: Pick<TeamworkWorkflowConfig, "nodes" | "edges">,
  sizes: ReadonlyMap<string, { w: number; h: number }>,
  stageWidth: number,
): Map<string, NodeBox> {
  const { nodes, edges } = config;
  const { feedbackIds } = teamworkDependencies(nodes, edges);
  const placed = computeLayoutPreset("vertical", nodes, edges.filter(edge => !feedbackIds.has(edge.id)))
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const rows = new Map<number, typeof placed>();
  for (const node of placed) {
    const row = rows.get(node.y) ?? [];
    row.push(node);
    rows.set(node.y, row);
  }
  const boxes = new Map<string, NodeBox>();
  const columnWidth = Math.round(Math.max(142, Math.min(186, ((stageWidth || 390) - 40) / 2)));
  let y = 0;
  for (const row of rows.values()) {
    const width = row.length === 1 ? 238 : columnWidth;
    const stride = width + 18;
    let height = 90;
    row.forEach(({ id }, i) => {
      const h = sizes.get(id)?.h ?? 90;
      const x = (i - (row.length - 1) / 2) * stride - width / 2;
      boxes.set(id, { id, x, y, w: width, h });
      height = Math.max(height, h);
    });
    y += height + 60;
  }
  return boxes;
}
