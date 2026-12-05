import { useEffect, useState } from "react";
import { GROUP_ROOM_ACTIVITY_CAPABILITY, groupRoomActivitySchema, type GroupRoomActivity } from "../../src/client-protocol/group-members.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import type { HubConnection } from "./connection.js";

export type GroupRoomActivityRead = { data?: GroupRoomActivity; error: boolean; refresh: () => void };

export function useGroupRoomActivity(connection: HubConnection, groupId: string | undefined, conversationId: string | undefined, active: boolean, discussionId?: string): GroupRoomActivityRead | undefined {
  const user = connection.state.user;
  const online = active && !!groupId && !!conversationId && !!user && connection.state.status === "online" && !connection.isReadOnly
    && connection.state.hostCapabilities?.includes(GROUP_ROOM_ACTIVITY_CAPABILITY);
  const scope = JSON.stringify([connection.identity.hubPublicKey, user?.id, groupId, conversationId, discussionId]);
  const [result, setResult] = useState<{ scope: string; data?: GroupRoomActivity; error: boolean }>();
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (!online) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        if (document.visibilityState === "hidden") return;
        const query = discussionId ? `?discussion=${encodeURIComponent(discussionId)}` : "";
        const data = groupRoomActivitySchema.parse(await connection.http(`/api/groups/${groupId}/rooms/${conversationId}/activity${query}`, {
          signal: anySignal([controller.signal, timeoutSignal(8_000)]),
        }));
        if (data.groupId !== groupId || data.conversationId !== conversationId) throw new Error("group_room_activity_scope_mismatch");
        if (!controller.signal.aborted) setResult({ scope, data, error: false });
      } catch {
        if (!controller.signal.aborted) setResult({ scope, error: true });
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void read(), 4_000);
      }
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [connection, groupId, conversationId, discussionId, scope, online, refresh]);

  if (!online) return undefined;
  return { data: result?.scope === scope ? result.data : undefined, error: result?.scope === scope && result.error, refresh: () => setRefresh(old => old + 1) };
}
