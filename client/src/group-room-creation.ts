import { z } from "zod";
import { conversationSchema, idSchema, type Conversation } from "../../src/client-protocol/index.js";
import { createGroupRoomInputSchema, GROUP_ROOM_IDEMPOTENCY_CAPABILITY, type CreateGroupRoomInput } from "../../src/client-protocol/group-members.js";
import { timeoutSignal } from "./abort-signals.js";
import type { HubConnection } from "./connection.js";
import { HubHttpError } from "./http-error.js";

const attemptSchema = z.object({ requestId: idSchema, input: createGroupRoomInputSchema }).strict();
export type GroupRoomAttempt = z.infer<typeof attemptSchema>;

export function roomRetryAvailable(connection: HubConnection) {
  return !!connection.state.hostCapabilities?.includes(GROUP_ROOM_IDEMPOTENCY_CAPABILITY);
}
function attemptKey(connection: HubConnection, groupId: string) {
  return `group-room:${connection.identity.hubPublicKey}:${connection.state.user?.id}:${groupId}:topic`;
}

export async function pendingGroupRoom(connection: HubConnection, groupId: string) {
  const raw = await connection.cache.operationRecord(attemptKey(connection, groupId));
  return raw ? attemptSchema.parse(JSON.parse(raw)) : undefined;
}

export async function abandonPendingGroupRoom(connection: HubConnection, groupId: string, requestId: string): Promise<boolean> {
  const key = attemptKey(connection, groupId);
  const raw = await connection.cache.operationRecord(key);
  if (!raw || attemptSchema.parse(JSON.parse(raw)).requestId !== requestId) return false;
  return connection.cache.updateOperationIfMatches(key, raw, "");
}

export async function requestGroupRoom(connection: HubConnection, groupId: string, requestId: string, input: CreateGroupRoomInput): Promise<Conversation> {
  const path = `/api/groups/${groupId}/rooms?requestId=${encodeURIComponent(requestId)}`;
  const raw = await connection.http(path, {
    method: "POST",
    body: JSON.stringify(input),
    signal: timeoutSignal(20_000),
  });
  const { room } = z.object({ room: conversationSchema }).parse(raw);
  if (room.parentId !== groupId || room.type !== "group") throw new Error("group_room_receipt_mismatch");
  return room;
}

export async function createGroupRoom(connection: HubConnection, groupId: string, input: CreateGroupRoomInput, expectedRequestId?: string): Promise<Conversation> {
  if (!roomRetryAvailable(connection)) throw new Error("group_room_retry_unavailable");
  const key = attemptKey(connection, groupId);
  const existing = await connection.cache.operationRecord(key);
  const pending = existing ? attemptSchema.parse(JSON.parse(existing)) : undefined;
  if (pending?.requestId !== expectedRequestId) throw new Error("group_room_attempt_changed");
  const attempt = pending ?? { requestId: crypto.randomUUID(), input };
  const stored = existing || JSON.stringify(attempt);
  if (!await connection.cache.updateOperationIfMatches(key, existing, stored)) throw new Error("group_room_attempt_changed");
  if (!roomRetryAvailable(connection)) throw new Error("group_room_retry_unavailable");
  try {
    const receipt = await requestGroupRoom(connection, groupId, attempt.requestId, attempt.input);
    const room = await connection.cacheCreatedConversation(receipt);
    await connection.cache.clearOperationIfMatches(key, stored).catch(() => undefined);
    return room;
  } catch (error) {
    if (error instanceof HubHttpError && ["group_member_changed", "idempotency_conflict"].includes(error.code)) {
      await connection.cache.clearOperationIfMatches(key, stored);
    }
    throw error;
  }
}
