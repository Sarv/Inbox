import { findInboxFolder } from '@sarvinbox/core/folder-mapping';

import { useEmailStore } from '../store/email-store';

/**
 * Open the list of one category in the Inbox of the account on screen: what the tiles of
 * the AI dashboard count. Whatever folder, search or All Inboxes view was open before is
 * left first, or the list would show another number of emails than the tile.
 */
export async function openInboxCategory(category: string): Promise<void> {
  const { folders, selectFolder } = useEmailStore.getState();
  const inbox = findInboxFolder(folders);
  if (inbox) selectFolder(inbox.id);
  await useEmailStore.getState().loadAICategoryEmails(category);
}
