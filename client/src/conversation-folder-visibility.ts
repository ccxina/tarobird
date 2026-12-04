import type { ConversationFoldersState } from '../../src/client-protocol/conversation-folders.js';
import type { Conversation } from '../../src/client-protocol/index.js';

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
