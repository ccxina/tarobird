import type { ConversationFoldersState } from '../../src/client-protocol/conversation-folders.js';
import type { Conversation } from '../../src/client-protocol/index.js';

/** Folders store top-level assignments. A topic shown as its own row inherits
 * the parent group's folder, while global pins are handled before grouping. */
export function conversationFolderLookup(state: ConversationFoldersState | undefined) {
  const known = new Set(state?.folders.map(folder => folder.id));
  const assignments = new Map(state?.assignments.map(item => [item.conversationId, item.folderId]));
  return (chat: Pick<Conversation, 'id' | 'parentId'>): string | null => {
    const assigned = assignments.get(chat.parentId ?? chat.id);
    return assigned && known.has(assigned) ? assigned : null;
  };
}

/** Both conversation removal and Bot deletion archive chats and retain their
 * folder assignments. A missing chat may still be loading. Only confirmed
 * archive records count toward hiding a named folder from the list. */
export function archivedOnlyFolderIds(
  assignments: ConversationFoldersState['assignments'] | undefined,
  conversations: readonly Pick<Conversation, 'id' | 'archived'>[],
): ReadonlySet<string> {
  const archivedChats = new Set(conversations.filter(chat => chat.archived).map(chat => chat.id));
  const archivedFolders = new Set<string>();
  const activeOrUnknownFolders = new Set<string>();
  for (const { conversationId, folderId } of assignments ?? []) {
    const folders = archivedChats.has(conversationId) ? archivedFolders : activeOrUnknownFolders;
    folders.add(folderId);
  }
  for (const folderId of activeOrUnknownFolders) archivedFolders.delete(folderId);
  return archivedFolders;
}

export function showsFolderSection(
  folderId: string | null,
  matchingRows: number,
  filtered: boolean,
  archivedOnly?: ReadonlySet<string>,
): boolean {
  return matchingRows > 0 || folderId !== null && !filtered && !archivedOnly?.has(folderId);
}
