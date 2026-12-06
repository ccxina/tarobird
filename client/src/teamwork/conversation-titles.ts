import type { TeamworkNode } from "../../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../AdhdBoard.js";

export function teamworkDisplayNodes(nodes: readonly TeamworkNode[], hosts: readonly AdhdHost[]): TeamworkNode[] {
  return nodes.map(node => {
    const host = hosts.find(entry => entry.host.publicKey === node.hostPublicKey);
    const connection = host?.connection;
    const conversation = node.conversationId && connection && !connection.isReadOnly && !connection.isClosed && !host?.blocked
      ? host?.directory?.conversations.find(chat => chat.id === node.conversationId && !chat.hidden)
      : undefined;
    // Keep the saved label when the authorized directory has no entry.
    return conversation?.title ? { ...node, conversationTitle: conversation.title } : node;
  });
}
