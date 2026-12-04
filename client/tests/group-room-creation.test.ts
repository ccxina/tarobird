import { describe, expect, it, vi } from "vitest";
import { GROUP_ROOM_IDEMPOTENCY_CAPABILITY } from "../../src/client-protocol/group-members.js";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { HubConnection } from "../src/connection.js";
import { abandonPendingGroupRoom, createGroupRoom, pendingGroupRoom } from "../src/group-room-creation.js";

const groupId = "parent-group";
const originalRequest = { requestId: "original", input: { title: "Same title" } };
const newerRequest = { ...originalRequest, requestId: "newer" };
const room = { id: "topic", type: "group", title: "Same title", ownerId: "owner", parentId: groupId, botIds: ["alpha"], archived: false, createdAt: 0 } satisfies Conversation;

function fixture() {
  let record = JSON.stringify(originalRequest);
  const save = (value: string) => { record = value; };
  const cache = {
    operationRecord: vi.fn(async () => record),
    updateOperationIfMatches: vi.fn(async (_key: string, expected: string, value: string) => {
      if (record !== expected) return false;
      save(value);
      return true;
    }),
    clearOperationIfMatches: vi.fn(async (_key: string, expected: string) => {
      if (record === expected) save("");
    }),
  };
  const http = vi.fn(async () => ({ room }));
  const connection = {
    identity: { hubPublicKey: "host-key" },
    state: { user: { id: "owner" }, hostCapabilities: [GROUP_ROOM_IDEMPOTENCY_CAPABILITY] },
    cache, http, cacheCreatedConversation: async (value: Conversation) => value,
  } as unknown as HubConnection;
  const pending = () => pendingGroupRoom(connection, groupId);
  const abandon = () => abandonPendingGroupRoom(connection, groupId, originalRequest.requestId);
  return { connection, cache, http, pending, abandon, save };
}

describe("local isolated topic retry", () => {
  it("abandons the selected request without calling the Host and allows a new request", async () => {
    const { connection, http, pending, abandon } = fixture();
    expect(await abandon()).toBe(true);
    expect(await pending()).toBeUndefined();
    expect(http).not.toHaveBeenCalled();

    await expect(createGroupRoom(connection, groupId, originalRequest.input)).resolves.toEqual(room);
    expect(http).toHaveBeenCalledWith(expect.stringMatching(/^\/api\/groups\/parent-group\/rooms\?requestId=(?!original$)[\w-]+$/), expect.any(Object));
  });

  it("rejects a stale abandon or retry even when the new request uses the same title", async () => {
    const { connection, http, pending, abandon, save } = fixture();
    save(JSON.stringify(newerRequest));

    expect(await abandon()).toBe(false);
    await expect(createGroupRoom(connection, groupId, originalRequest.input, originalRequest.requestId)).rejects.toThrow("group_room_attempt_changed");
    expect(await pending()).toEqual(newerRequest);
    expect(http).not.toHaveBeenCalled();
  });

  it("preserves a replacement written between reading and abandoning the selected request", async () => {
    const { cache, pending, abandon, save } = fixture();
    cache.operationRecord.mockImplementationOnce(async () => {
      save(JSON.stringify(newerRequest));
      return JSON.stringify(originalRequest);
    });

    expect(await abandon()).toBe(false);
    expect(await pending()).toEqual(newerRequest);
  });

  it("propagates a failed abandonment and keeps the original retry", async () => {
    const { cache, pending, abandon } = fixture();
    cache.updateOperationIfMatches.mockRejectedValueOnce(new Error("disk full"));

    await expect(abandon()).rejects.toThrow("disk full");
    expect(await pending()).toEqual(originalRequest);
  });

  it("keeps a late receipt from clearing the next local attempt", async () => {
    const { connection, http, pending, abandon, save } = fixture();
    let finishRequest!: () => void;
    let started!: () => void;
    const requestStarted = new Promise<void>(resolve => { started = resolve; });
    http.mockImplementationOnce(() => {
      started();
      return new Promise(resolve => { finishRequest = () => resolve({ room }); });
    });

    const receipt = createGroupRoom(connection, groupId, originalRequest.input, originalRequest.requestId);
    await requestStarted;
    expect(await abandon()).toBe(true);
    save(JSON.stringify(newerRequest));
    finishRequest();
    await expect(receipt).resolves.toEqual(room);
    expect(await pending()).toEqual(newerRequest);
  });
});
