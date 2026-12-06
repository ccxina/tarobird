import { createContext, useContext, useEffect, useState } from "react";
import type { GroupMemberSession } from "../../src/client-protocol/group-members.js";
import { BotMessageHostsContext, botMessageHostId } from "./bot-message-hosts.js";
import type { HubConnection } from "./connection.js";

/** Opens group destinations in the workspace on their owning Host. */
export const GroupSessionNavigationContext = createContext<{
  openRemote?: (hostId: string, conversationId: string) => void;
  openItems?: (connection: HubConnection, groupId: string) => void;
}>({});

/** A cross-Host member's bound session, opened on its own Host through this
 * device's existing pairing there. Offered only when that Host is online and
 * shows this device the session as a direct chat with that Bot; the member's
 * Host then applies its own permissions to anything changed there. */
type RemoteSessionBinding = Pick<GroupMemberSession, "kind" | "hostId" | "hostPublicKey" | "sessionId" | "botId">;
export function useRemoteMemberSession(connection: HubConnection, member?: RemoteSessionBinding): (() => void) | undefined {
  const hosts = useContext(BotMessageHostsContext);
  const { openRemote } = useContext(GroupSessionNavigationContext);
  const entry = member?.kind === "remote" ? hosts.find(value => value.host.state === "ready" && !!value.host.publicKey
    && (member.hostPublicKey ? value.host.publicKey === member.hostPublicKey : botMessageHostId(value.host.publicKey) === member.hostId)) : undefined;
  const peer = entry?.connection;
  const usable = !!openRemote && !!entry && !!peer && peer !== connection && !entry.host.networkBlocked
    && !peer.isNetworkBlocked && !peer.isReadOnly && peer.state.status === "online" && !!peer.state.user?.id;
  const sessionId = member?.sessionId, botId = member?.botId, account = peer?.state.user?.id;
  const key = entry && sessionId && botId && account ? JSON.stringify([entry.host.id, sessionId, botId, account]) : "";
  const [verified, setVerified] = useState<{ peer: HubConnection; key: string }>();
  useEffect(() => {
    if (!usable || !peer || !sessionId || !botId) return;
    let cancelled = false;
    void peer.cache.conversation(sessionId).catch(() => undefined).then(bound => {
      if (!cancelled) setVerified(bound?.type === "direct" && !bound.hidden && !bound.archived && bound.botIds.includes(botId) ? { peer, key } : undefined);
    });
    return () => { cancelled = true; };
  }, [usable, peer, sessionId, botId, key]);
  return usable && entry && peer && sessionId && verified?.peer === peer && verified.key === key
    ? () => {
      if (peer.state.user?.id === account && peer.state.status === "online" && !peer.isReadOnly && !peer.isNetworkBlocked) {
        openRemote!(entry.host.id, sessionId);
      }
    } : undefined;
}
