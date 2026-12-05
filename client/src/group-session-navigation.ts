import { createContext, useContext, useEffect, useState } from "react";
import type { GroupMemberSession } from "../../src/client-protocol/group-members.js";
import { BotMessageHostsContext, botMessageHostId } from "./bot-message-hosts.js";
import type { HubConnection } from "./connection.js";

/** Opens a conversation on another paired Host (the App shell's host switch). */
export const GroupSessionNavigationContext = createContext<{ openRemote?: (hostId: string, conversationId: string) => void }>({});

/** A cross-Host member's bound session, opened on its own Host through this
 * device's existing pairing there. Offered only when that Host is online and
 * shows this device the session as a direct chat with that Bot; the member's
 * Host then applies its own permissions to anything changed there. */
export function useRemoteMemberSession(connection: HubConnection, member: GroupMemberSession): (() => void) | undefined {
  const hosts = useContext(BotMessageHostsContext);
  const { openRemote } = useContext(GroupSessionNavigationContext);
  const entry = member.kind === "remote" ? hosts.find(value => value.host.state === "ready" && !!value.host.publicKey
    && (member.hostPublicKey ? value.host.publicKey === member.hostPublicKey : botMessageHostId(value.host.publicKey) === member.hostId)) : undefined;
  const peer = entry?.connection;
  const usable = !!openRemote && !!entry && !!peer && peer !== connection && !entry.host.networkBlocked
    && !peer.isNetworkBlocked && !peer.isReadOnly && peer.state.status === "online" && !!peer.state.user?.id;
  const key = entry ? `${entry.host.id}:${member.sessionId}:${member.botId}` : "";
  const [verified, setVerified] = useState("");
  useEffect(() => {
    if (!usable || !peer) return;
    let cancelled = false;
    void peer.cache.conversation(member.sessionId).catch(() => undefined).then(bound => {
      if (!cancelled) setVerified(bound?.type === "direct" && !bound.archived && bound.botIds.includes(member.botId) ? key : "");
    });
    return () => { cancelled = true; };
  }, [usable, peer, member.sessionId, member.botId, key]);
  return usable && entry && verified === key ? () => openRemote!(entry.host.id, member.sessionId) : undefined;
}
