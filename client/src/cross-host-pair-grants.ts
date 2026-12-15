import { crossHostMessageGrantsSnapshotSchema, type CrossHostMessageGrantsSnapshot } from "../../src/client-protocol/bot-message-grants.js";
import { botMessageHostId } from "./bot-message-hosts.js";
import type { HubConnection } from "./connection.js";
import { HubHttpError } from "./http-error.js";

export const crossHostGrantsRoute = "/api/bot-messages/cross-host-grants";
type PairConnection = Pick<HubConnection, "identity" | "state" | "isReadOnly" | "http" | "saveCrossHostPairGrant">;
export type PairReceiver = {
  connection?: PairConnection;
  receiverId: string;
  sourceId: string;
  networkId?: string;
  online: boolean;
};
export type PairDirection =
  | { status: "enabled" | "disabled"; snapshot: CrossHostMessageGrantsSnapshot; scope: string }
  | { status: "unreachable" | "owner-required" | "unsupported" | "network-changed" | "unconfirmed"; snapshot?: undefined };

function pairConnectionStatus(receiver: PairReceiver): "unreachable" | "owner-required" | undefined {
  const { connection } = receiver;
  if (!receiver.online || !connection || connection.isReadOnly || connection.state.status !== "online") return "unreachable";
  if (connection.state.user?.role !== "owner") return "owner-required";
}

export function pairDirectionFromSnapshot(receiver: PairReceiver, snapshot?: CrossHostMessageGrantsSnapshot): PairDirection {
  const status = pairConnectionStatus(receiver);
  if (status) return { status };
  const key = receiver.connection?.identity.hubPublicKey;
  if (!snapshot || !key || snapshot.host.id !== receiver.receiverId || botMessageHostId(key) !== receiver.receiverId) return { status: "unconfirmed" };
  if (!snapshot.mutual) return { status: "unsupported" };
  const source = snapshot.hosts.find(host => host.id === receiver.sourceId && host.available);
  if (!receiver.networkId || snapshot.mutual.networkId !== receiver.networkId || !source) {
    return { status: "network-changed" };
  }
  if (!source.pairScope) return { status: "unsupported" };
  return { status: snapshot.mutual.sources.includes(receiver.sourceId) ? "enabled" : "disabled", snapshot, scope: source.pairScope };
}

export async function readPairDirection(receiver: PairReceiver, signal: AbortSignal): Promise<PairDirection> {
  const status = pairConnectionStatus(receiver);
  if (status) return { status };
  try {
    const snapshot = crossHostMessageGrantsSnapshotSchema.parse(await receiver.connection!.http(crossHostGrantsRoute, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    }));
    return pairDirectionFromSnapshot(receiver, snapshot);
  } catch (failure) {
    if (failure instanceof HubHttpError) {
      if (failure.status === 404 && failure.code === "not_found") return { status: "unsupported" };
      if (failure.status === 401 || failure.status === 403) return { status: "owner-required" };
    }
    return { status: pairConnectionStatus(receiver) ?? "unconfirmed" };
  }
}

export type HostPair = readonly [PairReceiver, PairReceiver];
export type PairDirections = readonly [PairDirection, PairDirection];

export function matchingPairScopes(first?: PairDirection, second?: PairDirection) {
  return !first?.snapshot || !second?.snapshot || first.scope === second.scope;
}

async function readPair([first, second]: HostPair, signal: AbortSignal): Promise<PairDirections> {
  return Promise.all([readPairDirection(first, signal), readPairDirection(second, signal)]);
}

/** Each receiver authorizes its own consent with an exact preflight revision.
 * A lost receipt is reconciled through GET, and never replays the write. */
export async function saveHostPair(receivers: HostPair, enabled: boolean, signal: AbortSignal): Promise<PairDirections> {
  const [first, second] = receivers;
  if (first.receiverId === second.receiverId || first.sourceId !== second.receiverId || second.sourceId !== first.receiverId || first.networkId !== second.networkId) {
    return [{ status: "network-changed" }, { status: "network-changed" }];
  }
  const before = await readPair(receivers, signal);
  if (signal.aborted) return before;
  if (enabled && (before.some(side => !side.snapshot) || receivers.some(pairConnectionStatus) || !matchingPairScopes(...before))) return before;

  const status = enabled ? "enabled" : "disabled";
  const changes = receivers.flatMap((receiver, index) => {
    const side = before[index]!;
    if (side.status === status || !side.snapshot?.mutual || pairConnectionStatus(receiver)) return [];
    return [{ receiver, revision: side.snapshot.revision, networkId: side.snapshot.mutual.networkId }];
  });
  if (!changes.length) return before;

  await Promise.allSettled(changes.map(({ receiver, revision, networkId }) => receiver.connection!.saveCrossHostPairGrant({
    operation: "cross-host-pair-grant", sourceHost: receiver.sourceId, networkId, revision, enabled,
  }, AbortSignal.any([signal, AbortSignal.timeout(12_000)]))));
  return readPair(receivers, signal);
}
