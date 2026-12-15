import type { TeamworkNode } from "../../../src/client-protocol/teamwork.js";
import { t } from "../i18n.js";

export function phoneTeamworkSummary(nodes: readonly TeamworkNode[]): string {
  const botsByHost = new Map<string, Set<string>>();
  for (const node of nodes) {
    let bots = botsByHost.get(node.hostPublicKey);
    if (!bots) {
      bots = new Set();
      botsByHost.set(node.hostPublicKey, bots);
    }
    bots.add(node.botId);
  }
  const botCount = Array.from(botsByHost.values()).reduce((sum, bots) => sum + bots.size, 0);
  return t("{0} 个 Bot · {1} 台主机", botCount, botsByHost.size);
}
