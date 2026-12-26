import type { SearchRange } from '@sarvinbox/core';

import { classifyFolder, folderDisplayName } from '../config/folder-mapping';

import type { EmailStore } from './types';

/** What the user chose beside the search box, and the view it was chosen in. */
export interface SearchRangeChoice {
  view: string;
  range: 'folder' | 'all';
}

export type RangeState = Pick<EmailStore,
  'activeAccountId' | 'selectedFolderId' | 'selectedVirtualFolder' | 'folders' | 'searchQuery' | 'searchRange' | 'searchRangeChoice'>;

/** The view a chosen range holds for: opening another folder or account starts again from that folder. */
export const searchRangeView = (state: Pick<RangeState, 'activeAccountId' | 'selectedFolderId' | 'selectedVirtualFolder'>): string =>
  JSON.stringify([state.activeAccountId, state.selectedFolderId, state.selectedVirtualFolder]);

/** Where the search on screen looks, for a key of the view; null while none is showing. One rule for ticks and for rows put back. */
export const searchPlaceKey = (
  state: { searchQuery?: string; searchFolderId?: string | null; searchRangeChoice?: SearchRangeChoice | null },
): unknown => (state.searchQuery ? [state.searchFolderId, state.searchRangeChoice?.range] : null);

export const chosenSearchRange = (state: RangeState): SearchRangeChoice['range'] | undefined =>
  state.searchRangeChoice?.view === searchRangeView(state) ? state.searchRangeChoice.range : undefined;

const ALL_MAIL = 'All mail';
const isUnified = (state: RangeState): boolean => state.selectedVirtualFolder === 'virtual-unified';

/** Where a search that names no folder looks in this view. */
function viewRangeName(state: RangeState): string {
  if (isUnified(state)) return 'All Inboxes';
  const folder = state.folders.find((candidate) => candidate.id === state.selectedFolderId);
  return folder ? folderDisplayName(folder, state.folders) : `${ALL_MAIL} except Sent`;
}

/** The place a search looked, in the words the folder list uses. */
export function searchRangeName(state: RangeState, range: SearchRange): string {
  if (range.kind === 'mailbox') return ALL_MAIL;
  if (!range.folder) return `${ALL_MAIL} except Sent`;
  // Without an id it is one folder of each account: its role names them all.
  return isUnified(state) && classifyFolder(range.folder) === 'inbox'
    ? 'All Inboxes' : folderDisplayName(range.folder, range.folder.id ? state.folders : []);
}

/** A place in the middle of a sentence: "all mail", but "Inbox" as the folder is called. */
export const inSentence = (place: string): string => place.replace(/^All mail/, 'all mail');

/** A folder the mail server is asked about, as the folder list names it. */
export const serverFolderName = (state: RangeState, folder: NonNullable<SearchRange['folder']>): string =>
  searchRangeName(state, { kind: 'folder', folder });

/** What a search of the mail server covers for the search on screen: one folder, or all the mail searched here. */
export function serverSearchPlace(state: RangeState): string {
  const [first, ...others] = state.searchRange?.servers ?? [];
  if (!first) return 'Inbox';
  return others.length > 0 ? inSentence(searchRangeName(state, state.searchRange!)) : serverFolderName(state, first);
}

export interface SearchRangeOption {
  value: 'folder' | 'all' | 'typed';
  label: string;
}

/**
 * The choices beside the search box, and which one the search on screen used.
 * `typed` is there only while the query itself says to look elsewhere
 * (`in:sent`), so that the box never names a place that was not searched.
 */
export function searchRangeOptions(state: RangeState): { value: SearchRangeOption['value']; options: SearchRangeOption[] } {
  const viewName = viewRangeName(state);
  const inPlace = (name: string): string => (name.startsWith(ALL_MAIL) ? name : `In ${name}`);
  const options: SearchRangeOption[] = [{ value: 'folder', label: inPlace(viewName) }, { value: 'all', label: ALL_MAIL }];
  const range = state.searchQuery ? state.searchRange : null;
  if (!range) return { value: chosenSearchRange(state) ?? 'folder', options };
  if (range.kind === 'mailbox') return { value: 'all', options };
  const name = searchRangeName(state, range);
  const isView = name === viewName && (!range.folder?.id || range.folder.id === state.selectedFolderId);
  return isView ? { value: 'folder', options } : { value: 'typed', options: [{ value: 'typed', label: inPlace(name) }, ...options] };
}
