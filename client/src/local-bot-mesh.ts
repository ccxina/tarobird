import { LOCAL_MESSAGE_GRANT_BATCH_LIMIT, type BotMessageGrantsCommand, type BotMessageGrantsSnapshot } from "../../src/client-protocol/bot-message-grants.js";

const includesSelf = (view: BotMessageGrantsSnapshot) => view.selfTargetSupported === true;

/** For each local Bot, the local targets it may not message yet.
 * Includes each Bot's own other conversations when the Host advertises `selfTargetSupported`;
 * older Hosts omit self-targets so unsupported self-grant writes are never sent. */
export function missingLocalGrants(view: BotMessageGrantsSnapshot): { sourceBot: string; targets: string[] }[] {
  const allowSelf = includesSelf(view);
  const allowed = new Set(view.grants.map(grant => `${grant.sourceBot}\u0000${grant.targetBot}`));
  return view.bots.flatMap(source => {
    const targets = view.bots
      .filter(target => (allowSelf || target.id !== source.id) && !allowed.has(`${source.id}\u0000${target.id}`))
      .map(target => target.id);
    return targets.length ? [{ sourceBot: source.id, targets }] : [];
  });
}

/** How many directed local grants exist out of N×N (when self-targets are supported)
 * or N×(N−1) on older Hosts. */
export function localMeshCounts(view: BotMessageGrantsSnapshot): { bots: number; total: number; allowed: number } {
  const bots = view.bots.length;
  const total = includesSelf(view) ? bots * bots : bots > 1 ? bots * (bots - 1) : 0;
  const missing = missingLocalGrants(view).reduce((sum, entry) => sum + entry.targets.length, 0);
  return { bots, total, allowed: total - missing };
}

/** Whether the one-click local mesh action has at least one directed pair to manage
 * (≥1 Bot on Hosts supporting self-targets; ≥2 Bots on older Hosts). */
export function canShowLocalMesh(view?: BotMessageGrantsSnapshot): boolean {
  return !!view && localMeshCounts(view).total > 0;
}

/** Apply the plan from the confirmed snapshot, advancing the revision after each signed write.
 * A conflict stops the plan and leaves reconciliation to the caller's next read. */
export async function applyLocalMesh(
  initial: BotMessageGrantsSnapshot,
  save: (command: BotMessageGrantsCommand) => Promise<BotMessageGrantsSnapshot>,
  onSourceComplete?: (view: BotMessageGrantsSnapshot) => void,
) {
  let current = initial;
  for (const { sourceBot, targets } of missingLocalGrants(initial)) {
    const includesOwn = targets.includes(sourceBot);
    for (let start = 0; start < targets.length; start += LOCAL_MESSAGE_GRANT_BATCH_LIMIT) {
      // Re-check the latest receipt capability before every batch so a Host
      // that drops `selfTargetSupported` on an earlier batch never receives a
      // self-target write in a later batch for the same or subsequent source.
      if (includesOwn && !includesSelf(current)) throw new Error("grants_changed");
      const changes = targets.slice(start, start + LOCAL_MESSAGE_GRANT_BATCH_LIMIT).map(targetBot => ({ targetBot, allowed: true }));
      current = await save({ operation: "local-message-grants", sourceBot, revision: current.revision, changes });
    }
    const granted = new Set(current.grants.filter(grant => grant.sourceBot === sourceBot).map(grant => grant.targetBot));
    if (includesOwn && !includesSelf(current) || !targets.every(target => granted.has(target))) throw new Error("grants_changed");
    onSourceComplete?.(current);
  }
}
