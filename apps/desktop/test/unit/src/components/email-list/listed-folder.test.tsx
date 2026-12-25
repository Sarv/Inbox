// @vitest-environment happy-dom
import type { ReactNode } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BulkActionBarProps } from '../../../../../src/components/email-list/types';
import { clearActionNotice, useActionNoticeStore } from '../../../../../src/store/action-notice';
import { cleanup, render } from '../../../../helpers/render';

// What the list's actions take while a search is on screen. The folder that was
// open before "Search mail" on a contact stays selected behind the results, and
// the list used to apply that folder's rules to them: with Trash open, choosing
// Inbox mail and pressing Delete did nothing at all.

const store = vi.hoisted(() => ({} as Record<string, any>));
const bar = vi.hoisted(() => ({ props: null as unknown as BulkActionBarProps }));
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign(
    (select?: (state: typeof store) => unknown) => select ? select(store) : store,
    { getState: () => store, setState: (patch: object) => Object.assign(store, patch), subscribe: () => () => {} },
  ),
}));
vi.mock('../../../../../src/appearance', () => ({ useAppearance: () => ({ hoverActions: false, snippetLines: 1 }) }));
vi.mock('../../../../../src/components/SearchBar', () => ({ SearchBar: ({ below }: { below?: ReactNode }) => <div>{below}</div> }));
vi.mock('../../../../../src/components/email-list/BulkActionBar', () => ({ BulkActionBar: (props: BulkActionBarProps) => { bar.props = props; return null; } }));
vi.mock('../../../../../src/components/email-list/CategoryFilterBar', () => ({ CategoryFilterBar: () => null }));
vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({ getCachedCategorySlugs: () => [], useCategoryName: () => null }));
vi.mock('../../../../../src/components/email-list/CompactThreadRow', () => ({ CompactThreadRow: () => null }));
vi.mock('../../../../../src/components/email-list/ThreadCard', () => ({ ThreadCard: () => null }));

const { EmailList } = await import('../../../../../src/components/email-list/EmailList');

const message = (id: string, tags: string) => ({
  id, threadId: `t-${id}`, accountId: 'account-a', date: id === 'one' ? 1_001 : 1_000, tags,
  rawBody: '<p>Message.</p>', fromAddress: 'sender@example.test', toAddress: 'me@example.test',
});
const folders = [
  { id: 'inbox', name: 'Inbox', path: 'INBOX', totalCount: 2, lastSyncTime: 1 },
  { id: 'trash', name: 'Trash', path: 'Trash', specialUse: '\\Trash', totalCount: 2, lastSyncTime: 1 },
  { id: 'drafts', name: 'Drafts', path: 'Drafts', specialUse: '\\Drafts', totalCount: 2, lastSyncTime: 1 },
];

/** Render the search results, choose everything, and press Delete. */
function deleteAllOf(view: Record<string, unknown>) {
  Object.assign(store, view);
  render(<EmailList />);
  act(() => bar.props.onSelectAll());
  act(() => bar.props.onBulkDelete());
}

beforeEach(() => {
  for (const key of Object.keys(store)) delete store[key];
  Object.assign(store, {
    emails: [], searchResults: [], selectedEmailId: null, highlightedEmailId: null,
    selectedFolderId: 'trash', selectedVirtualFolder: null, viewingAICategory: null,
    viewingSnoozed: false, viewingSection: null, viewingSectionLabel: null, viewingSectionPageSize: 50,
    folders, accounts: [], activeAccountId: 'account-a',
    inboxType: 'default', inboxSections: [], sectionData: {}, sectionLoading: new Set(),
    activeInboxFilter: null, activeInboxFilterLabel: null,
    loadingEmails: false, loadingMoreEmails: false, hasMoreEmails: false, emailsPage: 0, emailsTotal: 2,
    searchQuery: 'invoice', searchFolderId: null, searchFilter: null, searching: false, searchPage: 0, searchHasMore: false, searchTotal: 2,
    searchingServer: false, serverSearchStatus: null, searchSuggestions: [],
    viewMode: 'no-split', syncing: false, syncingFolders: new Map(), showImportanceMarkers: false,
    goToEmailPage: vi.fn(), goToSearchPage: vi.fn(), fetchBodiesForVisibleEmails: vi.fn(), bulkRemoveEmails: vi.fn(),
  });
  localStorage.clear();
  clearActionNotice();
});
afterEach(cleanup);

const notice = () => useActionNoticeStore.getState().notice?.text;

describe('EmailList — whose rules the results of a search follow', () => {
  // Breaks: nothing the user chose in the results is deleted, and nobody says so;
  // or the bar offers "Restore" for mail that is not in Trash.
  it.each(['trash', 'drafts'])('none of the open folder\'s (%s) when the search covers all folders', (selectedFolderId) => {
    deleteAllOf({ selectedFolderId, searchResults: [message('one', '|INBOX|'), message('two', '|Projects|')] });
    expect(store.bulkRemoveEmails).toHaveBeenCalledExactlyOnceWith(['one', 'two'], 'delete');
    expect(bar.props.isTrashView).toBe(false);
    expect(notice()).toBeUndefined();
  });

  // Breaks: with Starred open, "Search mail" on a contact shows only that
  // person's starred mail, and nothing says the rest is missing.
  it('shows all results with Starred open behind them, and only starred ones of a search in Starred', () => {
    const results = { folders: [...folders, { id: 'starred', name: 'Starred', path: '[Gmail]/Starred', totalCount: 2, lastSyncTime: 1 }], selectedFolderId: 'starred',
      searchResults: [message('one', '|INBOX|starred|'), message('two', '|INBOX|')] };
    deleteAllOf(results);
    expect(store.bulkRemoveEmails).toHaveBeenLastCalledWith(['one', 'two'], 'delete');
    cleanup();
    deleteAllOf({ ...results, searchFolderId: 'starred' });
    expect(store.bulkRemoveEmails).toHaveBeenLastCalledWith(['one'], 'delete');
  });

  // Breaks: deleting a conversation found in Trash takes its Inbox part too.
  it('those of the folder the search is limited to', () => {
    deleteAllOf({ searchFolderId: 'trash', searchResults: [message('one', '|Trash|'), message('two', '|INBOX|')] });
    expect(store.bulkRemoveEmails).toHaveBeenCalledExactlyOnceWith(['one'], 'delete');
    expect(bar.props.isTrashView).toBe(true);
  });

  // Breaks: Delete in Trash does nothing and says nothing, when the chosen mail
  // has been moved out of Trash on another device since.
  it('says so when nothing chosen is in Trash any more', () => {
    deleteAllOf({ searchFolderId: 'trash', searchResults: [message('two', '|INBOX|')] });
    expect(store.bulkRemoveEmails).not.toHaveBeenCalled();
    expect(notice()).toContain('no longer in Trash');
  });

  // Breaks: with Trash open, a search moved to "All mail" (or one for in:inbox)
  // finds Inbox mail that Delete then does nothing for; and a search for in:trash
  // from the Inbox deletes the Inbox part of what it found.
  it('those of the place main says it searched, whatever folder it was started in', () => {
    const results = [message('one', '|INBOX|'), message('two', '|Trash|')];
    deleteAllOf({ searchFolderId: 'trash', searchRange: { kind: 'mailbox' }, searchResults: results });
    expect(store.bulkRemoveEmails).toHaveBeenLastCalledWith(['one'], 'delete');
    expect(bar.props.isTrashView).toBe(false);
    cleanup();
    deleteAllOf({
      selectedFolderId: 'inbox', searchFolderId: 'inbox', searchResults: results,
      searchRange: { kind: 'folder', folder: { id: 'trash', path: 'Trash', name: 'Trash' }, named: ['trash'] },
    });
    expect(store.bulkRemoveEmails).toHaveBeenLastCalledWith(['two'], 'delete');
    expect(bar.props.isTrashView).toBe(true);
  });

  // THE regression: `in:trash` and `in:spam` in All Inboxes look in the folder of each account, and main
  // names no id. Ticked rows were offered Archive and Delete, no Restore and no Not spam, and Delete said
  // "already in Trash".
  it.each([['trash', '\\Trash', 'Trash', { isTrashView: true, isSpamView: false }], ['spam', '\\Junk', 'Spam', { isTrashView: false, isSpamView: true }]])(
    'those of Trash and Spam for the folder of every account (in:%s)', (name, specialUse, path, shows) => {
      deleteAllOf({
        selectedFolderId: null, selectedVirtualFolder: 'virtual-unified', searchFolderId: null, searchQuery: `in:${name}`,
        searchResults: [message('one', `|${path}|`), message('two', '|INBOX|')], searchRange: { kind: 'folder', folder: { path, name: path, specialUse }, named: [name] },
      });
      expect(bar.props).toMatchObject(shows);
      expect(store.bulkRemoveEmails.mock.calls[0]).toEqual([name === 'trash' ? ['one'] : ['one', 'two'], 'delete']);
    });
});
