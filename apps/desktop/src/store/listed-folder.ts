import { conversationFoldersOf, deletedOrJunkPaths } from '@sarvinbox/core/conversation-membership';

import type { ClassifiableFolder } from '../config/folder-mapping';
import { hasTag } from '../utils/tags';

import type { EmailStore } from './types';

/** The part of the mail store that says whose mail the list shows. */
export type ListedFolderState = Partial<Pick<EmailStore, 'searchQuery' | 'searchFolderId' | 'searchRange' | 'selectedFolderId'>>;

/**
 * The folder whose mail the list on screen shows, or null when it is not one
 * folder's. While a search is showing this is the folder the search looked in,
 * which need not be the open one: "Search mail" on a contact lists mail of every
 * folder and leaves the open folder selected behind it, and so does "All mail"
 * beside the search box. Main says where it looked (`searchRange`: `in:sent`
 * can name another folder); until it has, it is the folder the search asked for.
 *
 * What an action takes depends on the folder on screen (in Trash only mail that
 * is in Trash, in Drafts only drafts), so it is asked here, never read from
 * `selectedFolderId` alone.
 */
export function listedFolderId(state: ListedFolderState): string | null {
  if (!state.searchQuery) return state.selectedFolderId ?? null;
  const range = state.searchRange;
  return (range ? range.folder?.id : state.searchFolderId) ?? null;
}

/**
 * The path of the Trash or Spam folder the open message was opened from, or
 * undefined. Its conversation is then read as that folder holds it: the rest of it
 * lives elsewhere, and showing that hid the one mail the user had opened.
 *
 * Only for a message that is in that folder: a source of the Inbox Agent opens over
 * whatever list is behind it. Another account's folders are not known here.
 */
export function openDeletedFolder(
  state: ListedFolderState & Partial<Pick<EmailStore, 'folders' | 'emails' | 'searchResults' | 'threadEmails' | 'selectedEmailId' | 'viewAccountId' | 'activeAccountId'>>,
): string | undefined {
  if (state.viewAccountId && state.viewAccountId !== state.activeAccountId) return undefined;
  const listed = listedFolderId(state);
  const path = listed ? state.folders?.find((folder) => folder.id === listed)?.path : undefined;
  if (!path || !deletedOrJunkPaths(conversationFoldersOf(state.folders)).includes(path)) return undefined;
  const rows = [state.searchQuery ? state.searchResults : state.emails, state.threadEmails];
  const opened = rows.flatMap((some) => some ?? []).find((row) => row.id === state.selectedEmailId);
  return opened && hasTag(opened.tags, path) ? path : undefined;
}

/**
 * That folder itself, for what it IS (Trash, Spam). A search in All Inboxes
 * that names one (`in:trash`) looks in each account's own: main names no id
 * then, and the folder it describes stands for all of them. Taken for "no
 * folder", their mail was offered Archive and Delete instead of Restore, and
 * the keys said that it was in Trash already.
 */
export function listedFolderOf(state: ListedFolderState & { folders?: readonly (ClassifiableFolder & { id: string })[] }): ClassifiableFolder | null {
  const id = listedFolderId(state);
  if (id) return state.folders?.find((folder) => folder.id === id) ?? null;
  return (state.searchQuery ? state.searchRange?.folder : null) ?? null;
}

/** What the user is told when nothing they chose in Trash is in Trash. */
export const NOT_IN_TRASH_ANY_MORE_MESSAGE = 'The selected messages are no longer in Trash, so nothing was changed.';
