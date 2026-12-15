import {
  crossHostMessageGrantsSnapshotSchema,
  type CrossHostMessageGrantsCommand,
  type CrossHostMessageGrantsSnapshot,
} from "../../../src/client-protocol/bot-message-grants.js";
import {
  teamworkCrossHostDirections,
  type TeamworkCrossHostDirection,
  type TeamworkEdge,
  type TeamworkNode,
} from "../../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../AdhdBoard.js";

export type CrossHostDirectionStatus =
  | "allowed"
  | "missing"
  | "host_offline"
  | "owner_required"
  | "not_in_network"
  | "unsupported";

export interface TeamworkCrossHostPermissionCheck {
  direction: TeamworkCrossHostDirection;
  sourceMessageHostId: string;
  status: CrossHostDirectionStatus;
  canToggle: boolean;
  revision?: string;
}

const CROSS_HOST_GRANTS_ROUTE = "/api/bot-messages/cross-host-grants";
const messageHostIdCache = new Map<string, string>();

const connectionIds = new WeakMap<NonNullable<AdhdHost["connection"]>, number>();
let nextConnectionId = 0;

export function teamworkPermissionScope(
  nodes: readonly TeamworkNode[],
  edges: readonly TeamworkEdge[],
  hosts: readonly AdhdHost[],
  ownerScope: string | undefined,
): string {
  const directions = teamworkCrossHostDirections(nodes, edges);
  const hostByPublicKey = new Map(hosts.map(host => [host.host.publicKey, host]));
  const receivers = [...new Set(directions.flatMap(direction => [direction.targetHostPublicKey, direction.sourceHostPublicKey]))].map(publicKey => {
    const host = hostByPublicKey.get(publicKey);
    const connection = host?.connection;
    let id = connection && connectionIds.get(connection);
    if (connection && id === undefined) {
      id = ++nextConnectionId;
      connectionIds.set(connection, id);
    }
    return [id, host?.blocked, connection?.isReadOnly, connection?.state.status,
      connection?.state.user?.id, connection?.state.user?.role, connection?.sessionEpoch];
  });
  return JSON.stringify([ownerScope, directions, receivers]);
}

/** Browser-safe equivalent of `hub/bot-messages.ts::messageHostId(publicKey)`: `hub_<sha256(rawBase64Bytes)>`. */
export async function computeMessageHostId(publicKeyBase64: string): Promise<string> {
  const cached = messageHostIdCache.get(publicKeyBase64);
  if (cached) return cached;
  let bytes: Uint8Array;
  try {
    const normalized = publicKeyBase64.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.length % 4 === 0 ? normalized : normalized.padEnd(normalized.length + (4 - (normalized.length % 4)), "=");
    const binary = atob(padded);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  } catch {
    bytes = new TextEncoder().encode(publicKeyBase64);
  }
  const hashBuffer = await crypto.subtle.digest("SHA-256", bytes.buffer as ArrayBuffer);
  const hex = [...new Uint8Array(hashBuffer)].map(b => b.toString(16).padStart(2, "0")).join("");
  const id = `hub_${hex}`;
  messageHostIdCache.set(publicKeyBase64, id);
  return id;
}

/** Inspect every cross-host Bot/Host direction in the workflow against the receiving Host's live grants snapshot. */
export async function checkTeamworkCrossHostPermissions(
  nodes: readonly TeamworkNode[],
  edges: readonly Pick<TeamworkEdge, "id" | "fromNodeId" | "toNodeId">[],
  hosts: readonly AdhdHost[],
): Promise<TeamworkCrossHostPermissionCheck[]> {
  const directions = teamworkCrossHostDirections(nodes, edges);
  if (directions.length === 0) return [];

  const hostByPublicKey = new Map<string, AdhdHost>();
  for (const host of hosts) {
    hostByPublicKey.set(host.host.publicKey, host);
  }

  // Deduplicate snapshot reads per receiving Host.
  const snapshots = new Map<string, { snapshot?: CrossHostMessageGrantsSnapshot; status: CrossHostDirectionStatus }>();
  const targetKeys = [...new Set(directions.map(d => d.targetHostPublicKey))];

  async function readSnapshot(targetKey: string) {
    const targetHost = hostByPublicKey.get(targetKey);
    const conn = targetHost?.connection;
    if (!targetHost || !conn || targetHost.blocked || conn.state.status !== "online") {
      snapshots.set(targetKey, { status: "host_offline" });
      return;
    }
    if (conn.isReadOnly || conn.state.user?.role !== "owner") {
      snapshots.set(targetKey, { status: "owner_required" });
      return;
    }
    try {
      const raw = await conn.http(CROSS_HOST_GRANTS_ROUTE);
      const parsed = crossHostMessageGrantsSnapshotSchema.parse(raw);
      snapshots.set(targetKey, { snapshot: parsed, status: "missing" });
    } catch {
      snapshots.set(targetKey, { status: "unsupported" });
    }
  }
  await Promise.all(targetKeys.map(readSnapshot));
  // A directed grant only needs one read. Check both owner consents for pair policies.
  const senders = new Set<string>();
  for (const d of directions) {
    const snapshot = snapshots.get(d.targetHostPublicKey)?.snapshot;
    if (snapshot?.mutual?.sources.includes(await computeMessageHostId(d.sourceHostPublicKey)) && !snapshots.has(d.sourceHostPublicKey)) {
      senders.add(d.sourceHostPublicKey);
    }
  }
  await Promise.all([...senders].map(readSnapshot));

  const checks: TeamworkCrossHostPermissionCheck[] = [];
  for (const direction of directions) {
    const sourceMessageHostId = await computeMessageHostId(direction.sourceHostPublicKey);
    const targetState = snapshots.get(direction.targetHostPublicKey);
    if (!targetState || !targetState.snapshot) {
      checks.push({
        direction,
        sourceMessageHostId,
        status: targetState?.status ?? "host_offline",
        canToggle: false,
      });
      continue;
    }
    const snap = targetState.snapshot;
    const sourceInNetwork = snap.hosts.some(h => h.id === sourceMessageHostId && h.available);
    const targetBotLive = snap.bots.some(b => b.id === direction.targetBotId && !b.deleted);
    const isGranted = snap.grants.some(
      g => g.sourceHost === sourceMessageHostId && g.sourceBot === direction.sourceBotId && g.targetBot === direction.targetBotId,
    );
    const sender = snapshots.get(direction.sourceHostPublicKey)?.snapshot;
    const scope = snap.hosts.find(h => h.id === sourceMessageHostId && h.available)?.pairScope;
    const paired = !!scope && !!snap.mutual?.sources.includes(sourceMessageHostId)
      && sender?.host.id === sourceMessageHostId && snap.host.id === await computeMessageHostId(direction.targetHostPublicKey)
      && sender.mutual?.networkId === snap.mutual.networkId && sender.mutual.sources.includes(snap.host.id)
      && sender.hosts.some(h => h.id === snap.host.id && h.available && h.pairScope === scope)
      && sender.bots.some(b => b.id === direction.sourceBotId && !b.deleted && !b.pairExcluded)
      && snap.bots.some(b => b.id === direction.targetBotId && !b.deleted && !b.pairExcluded);
    if ((isGranted || paired) && sourceInNetwork && targetBotLive) {
      checks.push({
        direction,
        sourceMessageHostId,
        status: "allowed",
        canToggle: !paired,
        revision: snap.revision,
      });
    } else if (!sourceInNetwork) {
      checks.push({
        direction,
        sourceMessageHostId,
        status: "not_in_network",
        canToggle: false,
        revision: snap.revision,
      });
    } else {
      checks.push({
        direction,
        sourceMessageHostId,
        status: "missing",
        canToggle: targetBotLive,
        revision: snap.revision,
      });
    }
  }
  return checks;
}

/** Grant or revoke one exact cross-host Bot/Host direction on the receiving Host right from Teamwork UI. */
export async function setTeamworkCrossHostDirectionAllowed(
  hosts: readonly AdhdHost[],
  direction: TeamworkCrossHostDirection,
  allowed: boolean,
): Promise<void> {
  const targetHost = hosts.find(h => h.host.publicKey === direction.targetHostPublicKey);
  const conn = targetHost?.connection;
  if (!targetHost || !conn || targetHost.blocked || conn.state.status !== "online") {
    throw new Error("target_host_offline");
  }
  if (conn.isReadOnly || conn.state.user?.role !== "owner") {
    throw new Error("owner_required");
  }
  const sourceHost = await computeMessageHostId(direction.sourceHostPublicKey);
  const current = crossHostMessageGrantsSnapshotSchema.parse(await conn.http(CROSS_HOST_GRANTS_ROUTE));
  const command: CrossHostMessageGrantsCommand = {
    operation: "cross-host-message-grants",
    sourceHost,
    sourceBot: direction.sourceBotId,
    revision: current.revision,
    changes: [{ targetBot: direction.targetBotId, allowed }],
  };
  await conn.saveCrossHostMessageGrants(command);
}
