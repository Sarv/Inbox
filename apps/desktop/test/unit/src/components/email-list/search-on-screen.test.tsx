// @vitest-environment happy-dom
import type { SearchRange } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, cleanup, fire, render, settle, typeInto } from '../../../../helpers/render';

/**
 * A search from the box to the list, with the real store: where it looked, how
 * to look elsewhere, one total, newest first, and what is said when nothing is
 * found or the search fails.
 *
 * What breaks if this file fails: the user reads "nothing found", believes the
 * mail is lost, and is not told that only one folder was searched.
 */

vi.mock('../../../../../src/store/email-store', async () => {
  const [{ create }, { createSearchAISlice }] = await Promise.all([
    import('zustand'), import('../../../../../src/store/slices/search-ai-slice'),
  ]);
  return { useEmailStore: create<any>((set, get, api) => createSearchAISlice(set, get, api)) };
});
vi.mock('../../../../../src/appearance', () => ({ useAppearance: () => ({ hoverActions: false, snippetLines: 1 }) }));
vi.mock('../../../../../src/components/email-list/BulkActionBar', () => ({
  BulkActionBar: ({ totalCount }: { totalCount: number }) => <div data-selectable={totalCount} />,
}));
vi.mock('../../../../../src/components/email-list/CategoryFilterBar', () => ({ CategoryFilterBar: () => null }));
vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({
  getCachedCategorySlugs: () => [], useCategoryName: (slug: string | null) => (slug === 'category_7739f22d' ? '旅行' : null),
}));
vi.mock('../../../../../src/components/email-list/ThreadCard', () => ({
  ThreadCard: ({ thread }: { thread: { threadId: string } }) => <div data-row={thread.threadId} />,
}));

const { EmailList } = await import('../../../../../src/components/email-list/EmailList');
const { useEmailStore } = await import('../../../../../src/store/email-store');
const { setInboxFilter } = useEmailStore.getState();

const INBOX = { id: 'inbox', path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', totalCount: 9, lastSyncTime: 1 };
const SENT = { id: 'sent', path: '[Gmail]/Sent Mail', name: 'Sent Mail', specialUse: '\\Sent', totalCount: 9, lastSyncTime: 1 };
const TRASH = { id: 'trash', path: '[Gmail]/Bin', name: 'Bin', specialUse: '\\Trash', totalCount: 9, lastSyncTime: 1 };
const STARRED = { id: 'starred', path: '[Gmail]/Starred', name: 'Starred', specialUse: '\\Flagged', totalCount: 9, lastSyncTime: 1 };
const email = (id: string, date: number, over: Record<string, unknown> = {}) =>
  ({ id, threadId: `t-${id}`, date, tags: '|INBOX|', rawBody: '', fromAddress: 'raj@x.example', toAddress: 'me@x.example', ...over });

type Query = Record<string, any>;
const search = vi.fn<(query: Query) => Promise<{ success: boolean; data?: unknown[]; range?: SearchRange }>>();
const unifiedSearch = vi.fn<(options: Query) => Promise<Record<string, unknown>>>();
const searchCount = vi.fn(async (): Promise<{ success: boolean; data?: number }> => ({ success: true, data: total }));
const searchServer = vi.fn(async (): Promise<Record<string, unknown>> => ({ success: true, data: { skipped: false, matched: 0, alreadyLocal: 0, inserted: 0, emailIds: [], more: false } }));
let total = 0;
/** What main answers: `found` for every search, and the range the query asks for. */
let found: unknown[] = [];

/** Main's own rule, in small: a named folder wins, then the choice, then the open folder. */
const rangeFor = ({ labels = [], range, folderId }: Query): SearchRange => {
  const folders: Record<string, typeof INBOX> = { sent: SENT, trash: TRASH, inbox: INBOX };
  const [name] = labels as string[];
  if (name === 'all') return { kind: 'mailbox', named: [name], servers: [INBOX] };
  if (name && !folders[name]) return { kind: 'folder', folder: INBOX, unknown: [name] };
  if (name) return { kind: 'folder', folder: folders[name], named: [name], servers: [folders[name]] };
  if (range === 'all') return { kind: 'mailbox', servers: [INBOX] };
  const open = [INBOX, SENT, TRASH, STARRED].find((folder) => folder.id === folderId);
  return open ? { kind: 'folder', folder: open, servers: [open] } : { kind: 'view', servers: [INBOX] };
};

const mount = () => render(<EmailList />);
type View = ReturnType<typeof mount>;
const text = (view: View) => view.container.textContent ?? '';
const box = (view: View) => view.find('input[placeholder="Search emails..."]') as HTMLInputElement;
const range = (view: View) => view.byLabel('Where to search') as HTMLSelectElement;
const rangeText = (view: View) => range(view).selectedOptions[0].textContent;
const rowIds = (view: View) => view.all('[data-row]').map((row) => row.dataset.row);
const button = (view: View, label: string) => view.all('button').find((candidate) => candidate.textContent?.trim() === label) ?? null;
const submit = async (view: View, words: string) => {
  typeInto(box(view), words);
  fire(view.find('form'), 'submit');
  await settle();
};
const choose = async (select: HTMLSelectElement, value: string) => {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settle();
};

beforeEach(() => {
  localStorage.clear();
  found = [email('new', 300), email('old', 100)];
  total = 2;
  search.mockReset().mockImplementation(async (query) => ({ success: true, data: rangeFor(query).unknown ? [] : found, range: rangeFor(query) }));
  searchCount.mockClear();
  searchServer.mockClear();
  window.electronAPI = {
    ai: { search, searchCount, searchSuggest: vi.fn(async () => ({ success: true, data: [] })) },
    accounts: { unifiedSearch }, emails: { searchServer }, contacts: { list: vi.fn(async () => ({ success: true, data: { contacts: [] } })) },
  } as unknown as typeof window.electronAPI;
  act(() => {
    useEmailStore.getState().clearSearch();
    useEmailStore.setState({
      activeAccountId: 'a', accounts: [], folders: [INBOX, SENT, TRASH, STARRED] as never, emails: [], selectedEmailId: null, highlightedEmailId: null,
      selectedFolderId: 'inbox', selectedVirtualFolder: null, viewingAICategory: null, viewingSnoozed: false, viewingSection: null, viewingSectionLabel: null,
      viewingSectionPageSize: 50, inboxType: 'default', inboxSections: [], sectionData: {}, sectionLoading: new Set(), activeInboxFilter: null,
      activeInboxFilterLabel: null, loadingEmails: false, loadingMoreEmails: false, hasMoreEmails: false, emailsPage: 0, emailsTotal: 0,
      searchRangeChoice: null, viewMode: 'vertical', syncing: false, syncingFolders: new Set(), showImportanceMarkers: false,
      goToEmailPage: vi.fn(), fetchBodiesForVisibleEmails: vi.fn(), reloadInboxSettings: vi.fn(),
      loadAllSections: vi.fn(), setInboxFilter,
    } as never);
  });
});
afterEach(cleanup);

describe('where a search looks', () => {
  // Breaks: nothing beside the box says that only the open folder is searched.
  it('is said before and after searching, for every kind of view', async () => {
    const view = mount();
    expect(rangeText(view)).toBe('In Inbox');
    await submit(view, 'invoice');
    expect(rangeText(view)).toBe('In Inbox');
    act(() => useEmailStore.setState({ selectedFolderId: null, selectedVirtualFolder: 'virtual-unified', searchQuery: '' }));
    expect(rangeText(view)).toBe('In All Inboxes');
    // Starred, Snoozed and All Email search all mail, but leave out Sent.
    act(() => useEmailStore.setState({ selectedVirtualFolder: 'virtual-all' }));
    expect(rangeText(view)).toBe('All mail except Sent');
  });

  // Breaks: "All mail" is chosen and the search on screen still covers the Inbox.
  it('changes for the search on screen, and for the next one', async () => {
    const view = mount();
    await submit(view, 'invoice');
    expect(search.mock.lastCall![0]).toMatchObject({ textQuery: 'invoice', folderId: 'inbox' });
    await choose(range(view), 'all');
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.lastCall![0]).toMatchObject({ textQuery: 'invoice', range: 'all' });
    expect(rangeText(view)).toBe('All mail');
    await submit(view, 'budget');
    expect(search.mock.lastCall![0]).toMatchObject({ textQuery: 'budget', range: 'all' });
  });

  // Breaks: choosing a range before typing does nothing, or starts a search of nothing.
  it('can be chosen before anything is typed', async () => {
    const view = mount();
    await choose(range(view), 'all');
    expect(search).not.toHaveBeenCalled();
    expect(rangeText(view)).toBe('All mail');
    await submit(view, 'invoice');
    expect(search.mock.lastCall![0]).toMatchObject({ range: 'all' });
  });

  // Breaks: the box says "In Inbox" while "in:sent" searched Sent; or the old
  // "in:sent" stays in the query and wins over the new choice.
  it('follows a folder named in the query, and takes it out when another range is chosen', async () => {
    const view = mount();
    await submit(view, 'in:sent invoice');
    expect(rangeText(view)).toBe('In Sent');
    await choose(range(view), 'folder');
    expect(box(view).value).toBe('invoice');
    expect(search.mock.lastCall![0]).toMatchObject({ textQuery: 'invoice', range: 'folder' });
    expect(search.mock.lastCall![0]).not.toHaveProperty('labels');
    expect(rangeText(view)).toBe('In Inbox');
  });

  // Breaks: Sent Items is open and both the bar and the box say "Sent", the name
  // of another folder; or a search of Sent in every account is named after the
  // folder one of them has for it.
  it('calls a second folder of a role by its own name', async () => {
    const items = { ...SENT, id: 'items', path: 'Sent Items', name: 'Sent Items', specialUse: null };
    act(() => useEmailStore.setState({ folders: [INBOX, { ...SENT, path: 'Sent', name: 'Sent' }, items] as never, selectedFolderId: 'items' }));
    const view = mount();
    expect(rangeText(view)).toBe('In Sent Items');
    expect(view.all('span').map((span) => span.textContent)).toContain('Sent Items');
    search.mockResolvedValueOnce({ success: true, data: found, range: { kind: 'folder', folder: items, servers: [items] } });
    await submit(view, 'invoice');
    expect(rangeText(view)).toBe('In Sent Items');

    const { id: _id, ...ofEveryAccount } = items;
    act(() => useEmailStore.setState({ selectedFolderId: null, selectedVirtualFolder: 'virtual-unified', searchRange: { kind: 'folder', folder: ofEveryAccount, named: ['sent'] } }));
    expect(rangeText(view)).toBe('In Sent');
  });

  // Breaks: "in:sent" alone cannot be left: the choice searches for nothing.
  it('leaves a search that was only a folder: to all mail, or back to the list', async () => {
    const view = mount();
    await submit(view, 'in:sent');
    await choose(range(view), 'all');
    expect(box(view).value).toBe('in:all');
    expect(rangeText(view)).toBe('All mail');
    await choose(range(view), 'folder');
    expect(useEmailStore.getState().searchQuery).toBe('');
    expect(box(view).value).toBe('');
  });

  // Breaks: a search of all mail started from Starred drops what is not starred.
  it('lists what was found outside a starred folder', async () => {
    act(() => useEmailStore.setState({ selectedFolderId: 'starred' }));
    found = [email('plain', 300), email('star', 200, { tags: '|INBOX|starred|' })];
    const view = mount();
    await submit(view, 'invoice');
    expect(rowIds(view)).toEqual(['t-star']);
    await choose(range(view), 'all');
    expect(rowIds(view)).toEqual(['t-plain', 't-star']);
  });
});

describe('the results', () => {
  // Breaks (live note 62): results jump between dates because the AI's score
  // orders them when the inbox is sorted by priority.
  it('are newest first even when the inbox is sorted by priority', async () => {
    localStorage.setItem('sarvinbox-agent-config', JSON.stringify({ enabled: true, autoPrioritize: true }));
    localStorage.setItem('sarvinbox-agent-config-version', '4');
    found = [email('new', 300, { priorityScore: 1 }), email('mid', 200, { priorityScore: 99 }), email('old', 100, { priorityScore: 50 })];
    const view = mount();
    await submit(view, 'invoice');
    expect(rowIds(view)).toEqual(['t-new', 't-mid', 't-old']);
  });

  // Breaks: dates out of order in the inbox and no word on why; or "Sorted by
  // priority" over search results, which are newest first.
  it('stand without the note that the inbox is sorted by priority', async () => {
    localStorage.setItem('sarvinbox-agent-config', JSON.stringify({ enabled: true, autoPrioritize: true }));
    localStorage.setItem('sarvinbox-agent-config-version', '4');
    const view = mount();
    expect(text(view)).toContain('Sorted by priority');
    await submit(view, 'invoice');
    expect(text(view)).not.toContain('Sorted by priority');
    fire(view.byLabel('Clear search'), 'click');
    await settle();
    expect(text(view)).toContain('Sorted by priority');
    fire(button(view, 'Show newest first'), 'click');
    expect(text(view)).not.toContain('Sorted by priority');
  });

  // Breaks (live notes 61 and 65): "24 results", "1-24 of 24" and "1-24 of 53"
  // at once, and an empty "Important and unread" block above the results.
  it('are one flat list with one total, in a sectioned inbox too', async () => {
    act(() => useEmailStore.setState({
      inboxType: 'priority_first', selectedFolderId: 'inbox',
      inboxSections: [{ id: 's1', filter: 'important_unread', hideWhenEmpty: false }, { id: 's2', filter: 'starred' }] as never,
      sectionData: { s1: { threads: [], total: 0 }, s2: { threads: [], total: 53 } } as never,
    }));
    total = 24;
    // One of them is in a section, which must not make "select all" mean that one.
    found = Array.from({ length: 24 }, (_, index) => email(`e${index}`, 1000 - index, index === 5 ? { tags: '|INBOX|starred|' } : {}));
    const view = mount();
    await submit(view, 'invoice');
    expect(rowIds(view)).toHaveLength(24);
    expect(view.find('[data-selectable]')!.dataset.selectable).toBe('24');
    expect(text(view)).not.toMatch(/important/i);
    expect(text(view)).not.toContain('53');
    expect(text(view)).not.toContain('24 results');
    expect(text(view).match(/of 24/g)).toHaveLength(2);
  });
});

describe('the search box', () => {
  // THE regression (SET-D27): after a visit to Settings the box was empty over
  // the results of a search that was still on.
  it('names the search on screen when the list comes back, and one started elsewhere', async () => {
    const first = mount();
    await submit(first, 'budget');
    first.unmount();
    const view = mount();
    expect(box(view).value).toBe('budget');
    // "Search mail" on a contact.
    await act(async () => { await useEmailStore.getState().search('from:raj@x.example'); });
    expect(box(view).value).toBe('from:raj@x.example');
    act(() => useEmailStore.getState().clearSearch());
    expect(box(view).value).toBe('');
  });

  // Breaks: what is typed while the first results load is thrown away.
  it('keeps what is typed while a search runs', async () => {
    const view = mount();
    let answer!: (value: unknown) => void;
    search.mockReturnValueOnce(new Promise((resolve) => { answer = resolve as typeof answer; }));
    await submit(view, 'budget');
    typeInto(box(view), 'budget 2026');
    await act(async () => { answer({ success: true, data: found, range: { kind: 'mailbox' } }); });
    await settle();
    expect(box(view).value).toBe('budget 2026');
  });

  // THE regression (SET-D23): a quick filter chosen a second time goes off, and
  // "is:unread" stayed in the box over the whole list.
  it('is empty after a quick filter, whichever way it switched', async () => {
    const view = mount();
    const filtered = vi.fn(setInboxFilter);
    act(() => useEmailStore.setState({ setInboxFilter: filtered, inboxType: 'unread_first', inboxSections: [{ id: 's1', filter: 'unread' }] } as never));
    const choose = async (name: string) => {
      act(() => { box(view).blur(); box(view).focus(); });
      fire(button(view, name), 'click');
      await settle();
    };
    for (const on of [true, false]) {
      await choose('Unread');
      expect(box(view).value).toBe('');
      expect(text(view).includes('Filtered: Unread')).toBe(on);
    }
    // Typed, it is wanted, also when it is on already (DAY-1).
    for (let times = 0; times < 2; times += 1) {
      await submit(view, 'is:unread');
      expect(box(view).value).toBe('');
      expect(text(view)).toContain('Filtered: Unread');
    }
    // Another one takes its place.
    await choose('Starred');
    expect(text(view)).toContain('Filtered: Starred');
    fire(view.byLabel('Clear filter'), 'click');
    expect(filtered).toHaveBeenLastCalledWith(null);
    expect(search).not.toHaveBeenCalled();
  });

  // Breaks: "Unread" is clicked beside the results of a search, and the list
  // behind them loses the filter instead of being shown with it.
  it('shows the filter of the list behind a search when it is clicked again', async () => {
    const view = mount();
    act(() => useEmailStore.setState({
      activeInboxFilter: { isUnread: true }, activeInboxFilterLabel: 'Unread', inboxType: 'unread_first', inboxSections: [{ id: 's1', filter: 'unread' }],
    } as never));
    await submit(view, 'invoice');
    typeInto(box(view), '');
    act(() => { box(view).blur(); box(view).focus(); });
    fire(button(view, 'Unread'), 'click');
    await settle();
    expect(useEmailStore.getState()).toMatchObject({ searchQuery: '', activeInboxFilter: { isUnread: true }, activeInboxFilterLabel: 'Unread' });
    expect(text(view)).toContain('Filtered: Unread');
  });

  // THE regression (SET-D25): "deliv" and a click on "delivery" searched for
  // both words, and found less.
  it('completes the word being typed with the suggestion', async () => {
    const view = mount();
    typeInto(box(view), 'from:raj Deliv');
    act(() => useEmailStore.setState({ searchSuggestions: ['delivery'] }));
    fire(button(view, 'delivery'), 'click');
    await settle();
    expect(box(view).value).toBe('from:raj delivery');
    expect(search.mock.lastCall![0]).toMatchObject({ textQuery: 'delivery', from: 'raj' });
  });
});

describe('nothing found', () => {
  // Breaks (mail-list-9): "No results found" for mail that is in another folder.
  it('says where it looked, and searches all mail on one click', async () => {
    found = []; total = 0;
    const view = mount();
    await submit(view, 'invoice');
    expect(text(view)).toContain('Nothing found in Inbox.');
    found = [email('sent', 100)]; total = 1;
    fire(button(view, 'Search all mail'), 'click');
    await settle();
    expect(search.mock.lastCall![0]).toMatchObject({ textQuery: 'invoice', range: 'all' });
    expect(rowIds(view)).toEqual(['t-sent']);
  });

  // Breaks: after searching all mail the same button is offered again, and
  // nobody says that Trash was left out.
  it('says what all mail leaves out', async () => {
    found = []; total = 0;
    const view = mount();
    await choose(range(view), 'all');
    await submit(view, 'invoice');
    expect(text(view)).toContain('Nothing found in all mail.');
    expect(text(view)).toContain('Drafts, Spam and Trash were not searched.');
    expect(button(view, 'Search all mail')).toBeNull();
  });

  // Breaks: an AI category still narrows the search and nothing says so.
  it('names the category that narrows the search', async () => {
    found = []; total = 0;
    act(() => useEmailStore.setState({ viewingAICategory: 'category_7739f22d' }));
    const view = mount();
    await submit(view, 'invoice');
    expect(search.mock.lastCall![0]).toMatchObject({ aiCategory: 'category_7739f22d' });
    expect(text(view)).toContain('Nothing found in Inbox with the category 旅行.');
  });

  // Breaks: a mistyped folder looks like an empty one.
  it('says that a folder or label does not exist, and offers no server search', async () => {
    const view = mount();
    await submit(view, 'in:projekt invoice');
    expect(text(view)).toContain('No folder or label is called “projekt”.');
    expect(button(view, 'Search server')).toBeNull();
    expect(searchServer).not.toHaveBeenCalled();
  });
});

describe('a search that fails', () => {
  // Breaks: a failed search reads as "no such mail".
  it('says so and tries again on a click', async () => {
    const view = mount();
    search.mockResolvedValueOnce({ success: false });
    await submit(view, 'invoice');
    expect(view.find('[role="alert"]')!.textContent).toContain('Could not search your mail. Try again.');
    expect(text(view)).not.toContain('Nothing found');
    fire(button(view, 'Try again'), 'click');
    await settle();
    expect(rowIds(view)).toEqual(['t-new', 't-old']);
    expect(text(view)).not.toContain('Could not search');
  });

  // Breaks: "next" does nothing and says nothing.
  it('says that another page did not load, above the page that is there', async () => {
    total = 60;
    const view = mount();
    await submit(view, 'invoice');
    search.mockRejectedValueOnce(new Error('busy'));
    fire(view.byLabel('Older'), 'click');
    await settle();
    expect(rowIds(view)).toHaveLength(2);
    expect(view.find('[role="status"]')!.textContent).toBe('Could not search your mail. Try again.');
  });

  // Breaks: on All Inboxes one account's mail is missing from the results and
  // the list looks complete, or says "nothing found" for mail it never looked at.
  it('names the account that All Inboxes could not search, with and without results', async () => {
    act(() => useEmailStore.setState({
      selectedFolderId: null, selectedVirtualFolder: 'virtual-unified',
      accounts: [{ id: 'a', email: 'raj@work.example' }, { id: 'b', email: 'raj@home.example' }] as never,
    }));
    const note = 'Could not search raj@home.example. Mail from there is missing here.';
    unifiedSearch.mockResolvedValue({ success: true, data: found, total: 2, failedAccountIds: ['b'] });
    const view = mount();
    await submit(view, 'invoice');
    expect(rowIds(view)).toEqual(['t-new', 't-old']);
    expect(view.find('[role="status"]')!.textContent).toBe(note);

    unifiedSearch.mockResolvedValue({ success: true, data: [], total: 0, failedAccountIds: ['b'] });
    await submit(view, 'budget');
    expect(view.find('[role="alert"]')!.textContent).toContain(note);
    expect(text(view)).not.toContain('Nothing found');
    // TRANSIENT: every account answers on the next try, and the note goes.
    unifiedSearch.mockResolvedValue({ success: true, data: found, total: 2 });
    fire(button(view, 'Try again'), 'click');
    await settle();
    expect(rowIds(view)).toEqual(['t-new', 't-old']);
    expect(text(view)).not.toContain('Could not search');
  });
});

describe('the server search', () => {
  // Breaks (live note 63): the line says "all mail" while one folder is
  // searched, and a failure only brings the button back.
  it('names the folder it searches, and says when it failed', async () => {
    let answer!: (value: Record<string, unknown>) => void;
    searchServer.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const view = mount();
    await submit(view, 'in:sent invoice');
    expect(text(view)).toContain('Searching Sent on the server…');
    expect(text(view)).not.toContain('all mail on the server');
    await act(async () => { answer({ success: false, error: 'The mail server could not complete the search.' }); });
    expect(view.find('[role="status"]')!.textContent).toBe('The mail server could not complete the search.');
    // The button is there again, and works.
    fire(button(view, 'Search server'), 'click');
    await settle();
    expect(view.find('[role="status"]')!.textContent).toBe('Nothing more on the server, in Sent.');
  });

  // Breaks (LT-074): "All mail" is chosen, nothing is found, and the screen speaks
  // of the Inbox alone, so nobody knows whether the other folders were looked in.
  it('goes through the folders of all mail, and says which one it is at', async () => {
    const REISEN = { id: 'reisen', path: 'Reisen', name: 'Reisen', specialUse: null };
    act(() => useEmailStore.setState({ folders: [INBOX, SENT, REISEN] as never }));
    found = [];
    search.mockImplementation(async (query) => ({
      success: true, data: found, range: query.range === 'all' ? { kind: 'mailbox', servers: [INBOX, SENT, REISEN] } : rangeFor(query),
    }));
    const view = mount();
    await submit(view, 'zwergplanet');
    await choose(range(view), 'all');
    expect(view.find('[role="status"]')!.textContent).toBe('Nothing more on the server, in Inbox. The other 2 folders were not searched there.');
    fire(button(view, 'Search server')!.parentElement!, 'mouseover');
    await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Look in all mail on the mail server for matches not downloaded yet'));

    let answer!: (value: Record<string, unknown>) => void;
    searchServer.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    fire(button(view, 'Search server'), 'click');
    await settle();
    expect(text(view)).toContain('Searching Sent on the server… (1 of 2 folders)');
    await act(async () => { answer({ success: true, data: { skipped: false, matched: 0, alreadyLocal: 0, inserted: 0, emailIds: [], more: false } }); });
    await settle();
    expect(view.find('[role="status"]')!.textContent).toBe('Nothing more on the server, in all mail.');
  });

  // Breaks: a quick filter left on ("Has attachment") hides most of what a search
  // finds, "Nothing found" is said over mail that is there, and nothing on screen
  // says a filter is on.
  it('is not narrowed by the quick filter of the list behind it', async () => {
    const view = mount();
    act(() => useEmailStore.setState({ activeInboxFilter: { hasAttachments: true }, activeInboxFilterLabel: 'Has attachment' }));
    expect(text(view)).toContain('Filtered: Has attachment');
    await submit(view, 'invoice');
    expect(rowIds(view)).toEqual(['t-new', 't-old']);
    expect(text(view)).not.toContain('Nothing found');
    expect(text(view)).toContain('1–2 of 2');
    // Behind the search the filter is still there, as its rows are still filtered.
    fire(view.byLabel('Clear search'), 'click');
    await settle();
    expect(text(view)).toContain('Filtered: Has attachment');
  });

  it('clears the search from its chip', async () => {
    const view = mount();
    await submit(view, 'invoice');
    fire(view.byLabel('Clear search'), 'click');
    await settle();
    expect(useEmailStore.getState().searchQuery).toBe('');
    expect(view.byLabel('Clear search')).toBeNull();
  });
});

describe('Advanced Search', () => {
  const open = async (view: View) => { fire(view.find('button[aria-label="Advanced search"]'), 'click'); await settle(); };
  const form = (view: View, label: string) => view.all(`[aria-label="${label}"]`)[0] as HTMLSelectElement;

  // Breaks: the folder menu does nothing: Trash lists the Inbox, and "All mail"
  // stays in the open folder (mail-list-5, mail-list-9).
  it('searches the folder, or all the mail, that was chosen in it', async () => {
    const view = mount();
    await submit(view, 'invoice');
    await open(view);
    expect([...form(view, 'Folder to search').options].slice(0, 3).map((option) => option.textContent)).toEqual(['In Inbox', 'All mail', 'Sent']);
    await choose(form(view, 'Folder to search'), 'in:trash');
    fire(button(view, 'Search'), 'click');
    await settle();
    expect(box(view).value).toBe('invoice in:trash');
    expect(rangeText(view)).toBe('In Trash');

    await open(view);
    await choose(form(view, 'Folder to search'), 'range:all');
    fire(button(view, 'Search'), 'click');
    await settle();
    expect(box(view).value).toBe('invoice');
    expect(search.mock.lastCall![0]).toMatchObject({ textQuery: 'invoice', range: 'all' });
    expect(rangeText(view)).toBe('All mail');
  });

  // Breaks: "1 week" without a date is dropped, and mail of every date is listed.
  it('does not search with half a period, and says what is missing', async () => {
    const view = mount();
    await open(view);
    await choose(form(view, 'Period'), '7');
    fire(button(view, 'Search'), 'click');
    await settle();
    expect(view.find('[role="alert"]')!.textContent).toContain('Choose a date too');
    expect(search).not.toHaveBeenCalled();
    typeInto(view.byLabel('Last day'), '2026-12-10');
    expect(view.find('[role="alert"]')).toBeNull();
    fire(button(view, 'Search'), 'click');
    await settle();
    expect(box(view).value).toBe('after:2026-12-03 before:2026-12-10');
    expect(search.mock.lastCall![0]).toMatchObject({ dateFrom: expect.any(Number), dateTo: expect.any(Number) });
  });

  // Breaks: "1.5 MB" is looked for as text and finds nothing; or a size that is
  // no size is dropped, and mail of every size is listed.
  it('searches by a size that is not whole, and refuses one that is no number', async () => {
    const view = mount();
    await open(view);
    for (const wrong of ['-3', '1e3', '10m', 'big', '1.2.3']) {
      typeInto(view.byLabel('Size'), wrong);
      expect(view.find('[role="alert"]')!.textContent).toBe('Write the size as a number, such as 10 or 1.5.');
      fire(button(view, 'Search'), 'click');
      await settle();
    }
    expect(search).not.toHaveBeenCalled();
    typeInto(view.byLabel('Size'), '1.5');
    expect(view.find('[role="alert"]')).toBeNull();
    fire(button(view, 'Search'), 'click');
    await settle();
    expect(box(view).value).toBe('larger:1.5m');
    expect(search.mock.lastCall![0]).toMatchObject({ sizeMin: 1.5 * 1024 * 1024 });
    // The form shows it again as it was written.
    await open(view);
    expect((view.byLabel('Size') as HTMLInputElement).value).toBe('1.5');
  });

  // Breaks: changing the range beside the box empties a half-filled form, or the
  // form still shows the old range.
  it('keeps what was typed in it when the range beside the box changes', async () => {
    const view = mount();
    await open(view);
    typeInto(view.all('input[type="text"]').find((input) => input !== box(view))!, 'raj@x.example');
    await choose(range(view), 'all');
    fire(button(view, 'Search'), 'click');
    await settle();
    expect(box(view).value).toBe('from:raj@x.example');
    expect(search.mock.lastCall![0]).toMatchObject({ from: 'raj@x.example', range: 'all' });
  });

  // Breaks: Clear leaves a field behind and the next search is narrower than it
  // looks; or the old results stay on screen under an empty box.
  it('starts empty after Clear, and an empty form ends the search', async () => {
    const view = mount();
    await submit(view, 'has:attachment larger:5m in:trash invoice');
    await open(view);
    // The last one: the first is the box's own.
    fire(view.all('button').filter((candidate) => candidate.textContent === 'Clear').at(-1)!, 'click');
    expect(box(view).value).toBe('has:attachment larger:5m in:trash invoice');
    fire(button(view, 'Search'), 'click');
    await settle();
    // Nothing is asked for, so the search is left and the list is back.
    expect(box(view).value).toBe('');
    expect(useEmailStore.getState().searchQuery).toBe('');
  });
});
