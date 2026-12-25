import { mailViewOf } from '../components/email-list/bulk-selection';
import { classifyFolder } from '../config/folder-mapping';

import { foldersOfAccount } from './account-folders';
import { listedFolderId } from './listed-folder';
import type { EmailStore } from './types';

/**
 * Does mail stay in the list on screen when it is archived, or moved to
 * `destination`? All Email, Starred, a label and a search of all mail show the
 * mail of every folder but Trash and Spam: there it is still listed, and taking
 * the row off made the list and its number shorter than they are, until it was
 * opened again. A list this cannot be said of for certain answers no: its rows
 * go at once, and the read that follows brings back what belongs there.
 */
export function staysListed(state: EmailStore, action: string, destination?: { folderId: string; accountId?: string }): boolean {
  if (action !== 'archive' && action !== 'move') return false;
  if (state.viewingSnoozed || state.viewingAICategory) return false;
  if (state.searchQuery ? state.searchRange?.kind === 'folder' || !!listedFolderId(state) : !state.selectedVirtualFolder) return false;
  if (mailViewOf(state).kind !== 'wide') return false;
  if (!destination) return true;
  const folder = foldersOfAccount(state, destination.accountId).find((each) => each.id === destination.folderId);
  const role = folder && classifyFolder(folder);
  return !!folder && role !== 'trash' && role !== 'spam';
}
