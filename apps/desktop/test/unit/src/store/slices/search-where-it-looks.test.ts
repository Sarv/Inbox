import type { SearchRange } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';

import { createSearchAISlice } from '../../../../../src/store/slices/search-ai-slice';

/**
 * A search in the store: the whole query reaches main, the screen learns where
 * main looked, and a search that failed says so.
 *
 * What breaks if this file fails: "larger:10m" on All Inboxes lists every email,
 * "All mail" is chosen and the Inbox searched, or a failed search reads as "you
 * have no such mail".
 */

vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({
  clearCategoryBadgeCache: vi.fn(), applyEmailCategories: vi.fn(), getCachedCategorySlugs: vi.fn(() => []), warmCategoryDefs: vi.fn(),
}));

type Answer = { success: boolean; data?: unknown[]; total?: number; range?: SearchRange; error?: string };
type ServerAnswer = { success: boolean; data?: { skipped: boolean; matched: number; alreadyLocal: number; inserted: number; emailIds: string[]; more: boolean }; error?: string };
const INBOX = { id: 'inbox', path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' };
const SENT = { id: 'sent', path: '[Gmail]/Sent Mail', name: 'Sent Mail', specialUse: '\\Sent' };
const rows = (count: number, from = 0) => Array.from({ length: count }, (_, index) => ({ id: `e${from + index}`, threadId: `t${from + index}`, date: 1000 - index, tags: '|INBOX|' }));
const inInbox: SearchRange = { kind: 'folder', folder: INBOX, servers: [INBOX] };

const api = {
  search: vi.fn<(query: Record<string, unknown>) => Promise<Answer>>(),
  searchCount: vi.fn<(query: Record<string, unknown>) => Promise<{ success: boolean; data?: number }>>(),
  unifiedSearch: vi.fn<(options: { accountIds: string[]; searchQuery: Record<string, unknown> }) => Promise<Answer>>(),
  searchServer: vi.fn<(params: { query: Record<string, unknown>; folderId?: string; maxFetch?: number }) => Promise<ServerAnswer>>(),
};
const serverFound = (over: Partial<NonNullable<ServerAnswer['data']>> = {}): ServerAnswer =>
  ({ success: true, data: { skipped: false, matched: 0, alreadyLocal: 0, inserted: 0, emailIds: [], more: false, ...over } });
const nothingNew = serverFound();

function harness(state: Record<string, unknown> = {}) {
  const store = createStore<any>((set, get, zustandApi) => ({
    ...createSearchAISlice(set, get, zustandApi),
    activeAccountId: 'account-a', accounts: [{ id: 'account-a' }, { id: 'account-b' }, { id: 'account-c', includeInUnified: false }],
    folders: [INBOX, SENT], selectedFolderId: 'inbox', selectedVirtualFolder: null,
    inboxType: 'default', inboxSections: [], emails: [], emailsPage: 0, emailsTotal: 0, selectedEmailId: null, sectionData: {}, viewingSnoozed: false,
    loadAllSections: vi.fn(async () => {}),
    ...state,
  }));
  return { get: store.getState, set: store.setState };
}

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('window', { electronAPI: { ai: { search: api.search, searchCount: api.searchCount }, accounts: { unifiedSearch: api.unifiedSearch }, emails: { searchServer: api.searchServer } } });
  for (const method of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  api.search.mockReset().mockResolvedValue({ success: true, data: rows(25), range: inInbox });
  api.searchCount.mockReset().mockResolvedValue({ success: true, data: 40 });
  api.unifiedSearch.mockReset().mockResolvedValue({ success: true, data: rows(2), total: 2, range: { kind: 'folder', folder: { path: 'INBOX', name: 'INBOX' } } });
  api.searchServer.mockReset().mockResolvedValue(nothingNew);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the whole query reaches main', () => {
  // Breaks: size, dates, cc, a label or a folder is dropped on All Inboxes, and
  // every email in every inbox is listed as if it had matched.
  it.each([
    ['larger:10m', { sizeMin: 10 * 1024 * 1024 }],
    ['smaller:5k', { sizeMax: 5120 }],
    ['cc:raj', { cc: 'raj' }],
    ['label:Work', { labels: ['Work'] }],
    ['in:sent', { labels: ['sent'] }],
    ['tag:vip is:unread', { tags: ['vip'], isUnread: true }],
    ['after:2026-12-01 before:2026-12-02', { dateFrom: expect.any(Number), dateTo: expect.any(Number) }],
    ['is:unread', { isUnread: true }],
  ])('%s on All Inboxes', async (query, filters) => {
    const { get } = harness({ selectedFolderId: null, selectedVirtualFolder: 'virtual-unified' });
    await get().search(query);
    expect(api.unifiedSearch).toHaveBeenCalledExactlyOnceWith({
      accountIds: ['account-a', 'account-b'], searchQuery: { ...filters, aiCategory: undefined }, limit: 25, offset: 0,
    });
    expect(get()).toMatchObject({ searchTotal: 2, searchHasMore: false });
  });

  // Breaks: the page and the total beside it answer different searches.
  it('asks for the page and its total with the same query', async () => {
    const { get } = harness();
    await get().search('in:sent larger:1k', { folderId: 'inbox', aiCategory: 'invoice' });
    const query = { labels: ['sent'], sizeMin: 1024, folderId: 'inbox', aiCategory: 'invoice' };
    expect(api.search).toHaveBeenCalledWith({ ...query, limit: 25, offset: 0 });
    expect(api.searchCount).toHaveBeenCalledWith(query);
    expect(get()).toMatchObject({ searchTotal: 40, searchHasMore: true });
  });
});

describe('a search from a page that lists no mail', () => {
  // Breaks: the address of a contact is clicked with the Outbox or the Follow-ups
  // open in Mail, and that page is shown again instead of the results.
  it.each(['virtual-outbox', 'virtual-follow-ups'])('leaves %s for the Inbox and searches everywhere', async (view) => {
    const { get, set } = harness({ selectedFolderId: null, selectedVirtualFolder: view });
    const selectFolder = vi.fn((id: string) => set({ selectedFolderId: id, selectedVirtualFolder: null, searchQuery: '' }));
    set({ selectFolder });
    await get().search('mira@example.test');
    expect(selectFolder).toHaveBeenCalledExactlyOnceWith('inbox');
    expect(get()).toMatchObject({ selectedVirtualFolder: null, searchQuery: 'mira@example.test', searching: false });
    expect(get().searchResults).toHaveLength(25);
    expect(api.search.mock.lastCall![0].folderId).toBeUndefined();
  });

  // The folders are still loading: the results are shown all the same.
  it('leaves the page when no Inbox is known yet, and stays in every other view', async () => {
    const selectFolder = vi.fn();
    const early = harness({ folders: [], selectedFolderId: null, selectedVirtualFolder: 'virtual-outbox', selectFolder });
    await early.get().search('invoice');
    expect(early.get()).toMatchObject({ selectedVirtualFolder: null, searchQuery: 'invoice' });
    const starred = harness({ selectedFolderId: null, selectedVirtualFolder: 'virtual-starred', selectFolder });
    await starred.get().search('invoice');
    expect(starred.get().selectedVirtualFolder).toBe('virtual-starred');
    expect(selectFolder).not.toHaveBeenCalled();
  });

  // An emptied box is no search: the page stays open.
  it('stays when the search is empty', async () => {
    const { get } = harness({ selectedFolderId: null, selectedVirtualFolder: 'virtual-outbox' });
    await get().search('  ');
    expect(get().selectedVirtualFolder).toBe('virtual-outbox');
  });
});

describe('the range', () => {
  // Breaks: the box says "Inbox" while the Sent folder was searched.
  it('keeps where main looked, and forgets it with the search', async () => {
    api.search.mockResolvedValue({ success: true, data: rows(25), range: { kind: 'folder', folder: SENT } });
    const { get } = harness();
    await get().search('in:sent', { folderId: 'inbox' });
    expect(get().searchRange).toEqual({ kind: 'folder', folder: SENT });
    get().clearSearch();
    expect(get()).toMatchObject({ searchRange: null, searchQuery: '', searchResults: [] });
    await get().search('in:sent', { folderId: 'inbox' });
    await get().search('  ');
    expect(get().searchRange).toBeNull();
  });

  // Breaks: the user picks "All mail" and the next search still covers one folder.
  it('sends the chosen range with every search of the view, and starts again in another view', async () => {
    const { get, set } = harness();
    await get().search('invoice', { folderId: 'inbox' });
    expect(api.search.mock.lastCall![0]).not.toHaveProperty('range');
    get().chooseSearchRange('all');
    await get().search('invoice', { folderId: 'inbox' });
    expect(api.search.mock.lastCall![0]).toMatchObject({ range: 'all' });
    await get().goToSearchPage(1);
    expect(api.search.mock.lastCall![0]).toMatchObject({ range: 'all', offset: 25 });
    // Another folder: its own mail again, not the whole mailbox unasked.
    set({ selectedFolderId: 'sent' });
    await get().search('invoice', { folderId: 'sent' });
    expect(api.search.mock.lastCall![0]).not.toHaveProperty('range');
  });

  // Breaks: "Unread" with "All mail" chosen filters the Inbox sections instead.
  it('a quick filter searches all mail when all mail is chosen', async () => {
    const setInboxFilter = vi.fn();
    const { get } = harness({ inboxType: 'priority', inboxSections: [{ id: 's1', filter: 'everything-else' }], setInboxFilter });
    await get().search('is:unread', { folderId: 'inbox' });
    expect(setInboxFilter).toHaveBeenCalledOnce();
    get().chooseSearchRange('all');
    await get().search('is:unread', { folderId: 'inbox' });
    expect(setInboxFilter).toHaveBeenCalledOnce();
    expect(api.search).toHaveBeenCalledWith(expect.objectContaining({ isUnread: true, range: 'all' }));
  });
});

describe('a local search that fails', () => {
  // Breaks: the results of the last search stay on screen under the new words,
  // or an empty list says the mail does not exist.
  it.each([
    ['main refuses', () => api.search.mockResolvedValue({ success: false, error: 'Could not search your mail.' })],
    ['the call throws', () => api.search.mockRejectedValue(new Error('ipc closed'))],
  ])('says so, shows no old results and does not go to the server when %s', async (_name, fail) => {
    const { get } = harness();
    await get().search('invoice');
    fail();
    await get().search('budget');
    expect(get()).toMatchObject({ searchResults: [], searchTotal: 0, searching: false, searchError: 'Could not search your mail. Try again.' });
    expect(api.searchServer).not.toHaveBeenCalled();
    // TRANSIENT: the same search works on the next try, and the message goes.
    api.search.mockResolvedValue({ success: true, data: rows(25), range: inInbox });
    await get().search('budget');
    expect(get()).toMatchObject({ searchError: null });
    expect(get().searchResults).toHaveLength(25);
  });

  // Breaks: "next page" does nothing at all when it fails, or empties the list.
  it('keeps the page on screen when another page does not load', async () => {
    const { get } = harness();
    await get().search('invoice');
    api.search.mockRejectedValueOnce(new Error('busy'));
    await get().goToSearchPage(1);
    expect(get()).toMatchObject({ searchPage: 0, searching: false, searchError: 'Could not search your mail. Try again.' });
    expect(get().searchResults).toHaveLength(25);
    await get().goToSearchPage(1);
    expect(get()).toMatchObject({ searchPage: 1, searchError: null });
  });

  // Breaks: an old search that fails late puts its message on the new one.
  it('ignores the failure of a search that was replaced', async () => {
    let fail!: (error: Error) => void;
    api.search.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const { get } = harness();
    const old = get().search('invoice');
    await get().search('budget');
    fail(new Error('late'));
    await old;
    expect(get()).toMatchObject({ searchQuery: 'budget', searchError: null });
    expect(get().searchResults).toHaveLength(25);
  });
});

describe('the server search', () => {
  // Breaks: "in:sent" searches the Inbox on the server; or dates go out in
  // seconds and mean January 1970.
  it('searches the folder main named, with every filter a server knows', async () => {
    api.search.mockResolvedValue({ success: true, data: rows(1), range: { kind: 'folder', folder: SENT, servers: [SENT] } });
    api.searchCount.mockResolvedValue({ success: true, data: 1 });
    const { get } = harness();
    await get().search('in:sent cc:raj larger:1k after:2026-12-10 invoice', { folderId: 'inbox' });
    expect(api.searchServer).toHaveBeenCalledOnce();
    const { query, folderId } = api.searchServer.mock.lastCall![0];
    expect(folderId).toBe('sent');
    expect(query).toMatchObject({ textQuery: 'invoice', cc: 'raj', sizeMin: 1024 });
    expect(new Date(query.dateFrom as number).getFullYear()).toBe(2026);
    expect(get().serverSearchStatus).toBe('Nothing more on the server, in Sent.');
  });

  // Breaks: the downloaded mail does not appear, or the line counts emails that
  // the filters keep off the list.
  it('says how many it added to the list', async () => {
    api.search.mockResolvedValueOnce({ success: true, data: rows(1), range: inInbox }).mockResolvedValue({ success: true, data: rows(4), range: inInbox });
    api.searchCount.mockResolvedValueOnce({ success: true, data: 1 }).mockResolvedValue({ success: true, data: 4 });
    api.searchServer.mockResolvedValue(serverFound({ matched: 9, alreadyLocal: 1, inserted: 8 }));
    const { get } = harness();
    await get().search('has:attachment invoice', { folderId: 'inbox' });
    expect(get()).toMatchObject({ searchTotal: 4, serverSearchStatus: 'Found 3 more on the server, in Inbox.' });
    expect(get().searchResults).toHaveLength(4);
  });

  // Breaks: an email the server found by its text is downloaded without that
  // text, so the list leaves it out and says there is nothing more.
  it('lists what the server matched, on every page and in the total, until the next search', async () => {
    api.search.mockResolvedValueOnce({ success: true, data: rows(1), range: inInbox }).mockResolvedValue({ success: true, data: rows(3), range: inInbox });
    api.searchCount.mockResolvedValueOnce({ success: true, data: 1 }).mockResolvedValue({ success: true, data: 60 });
    // Downloaded by an earlier search: nothing is new on this computer.
    api.searchServer.mockResolvedValue(serverFound({ matched: 2, alreadyLocal: 2, emailIds: ['e1', 'e2'] }));
    const { get } = harness();
    await get().search('invoice', { folderId: 'inbox' });
    const query = { textQuery: 'invoice', folderId: 'inbox', aiCategory: undefined, serverMatchIds: ['e1', 'e2'] };
    expect(api.search.mock.lastCall![0]).toEqual({ ...query, limit: 25, offset: 0 });
    expect(api.searchCount.mock.lastCall![0]).toEqual(query);
    expect(get().serverSearchStatus).toBe('Found 59 more on the server, in Inbox.');
    await get().goToSearchPage(1);
    expect(api.search.mock.lastCall![0]).toEqual({ ...query, limit: 25, offset: 25 });
    // The next search has its own answer from the server, or none.
    api.searchServer.mockResolvedValue(nothingNew);
    await get().search('budget', { folderId: 'inbox' });
    expect(api.search.mock.calls.filter(([sent]) => sent.textQuery === 'budget' && 'serverMatchIds' in sent)).toEqual([]);
  });

  // Breaks: "Search the server again for older matches" looks at the same
  // newest matches for ever; or what the search before found leaves the list
  // because its text has been downloaded since.
  it('looks further back each time, and keeps what was found before', async () => {
    api.search.mockResolvedValue({ success: true, data: rows(1), range: inInbox });
    api.searchCount.mockResolvedValue({ success: true, data: 1 });
    api.searchServer.mockResolvedValueOnce(serverFound({ matched: 300, inserted: 200, emailIds: ['e1', 'e2'], more: true }))
      .mockResolvedValueOnce({ success: false, error: 'The mail server is resting.' })
      .mockResolvedValueOnce(serverFound({ matched: 300, inserted: 100, emailIds: ['e2', 'e3'] }));
    const { get } = harness();
    await get().search('invoice', { folderId: 'inbox' });
    expect(get().serverSearchStatus).toContain('Search the server again for older matches.');
    // A search that failed has looked at nothing: the next one covers the same part.
    await get().searchServer();
    await get().searchServer();
    expect(api.searchServer.mock.calls.map(([params]) => params.maxFetch)).toEqual([200, 400, 400]);
    expect(api.search.mock.lastCall![0]).toMatchObject({ serverMatchIds: ['e1', 'e2', 'e3'] });
    expect(get().serverSearchStatus).not.toContain('again');
    // A new search starts from the newest again.
    api.searchServer.mockResolvedValue(nothingNew);
    await get().search('budget', { folderId: 'inbox' });
    expect(api.searchServer.mock.lastCall![0]).toMatchObject({ maxFetch: 200 });
  });

  // Breaks: the list grows and the line says nothing was added, because the
  // total could not be counted again.
  it('counts what it added from the list when the total cannot be counted', async () => {
    api.search.mockResolvedValueOnce({ success: true, data: rows(1), range: inInbox }).mockResolvedValue({ success: true, data: rows(4), range: inInbox });
    api.searchCount.mockResolvedValueOnce({ success: true, data: 1 }).mockRejectedValue(new Error('busy'));
    api.searchServer.mockResolvedValue(serverFound({ matched: 3, inserted: 3 }));
    const { get } = harness();
    await get().search('invoice', { folderId: 'inbox' });
    expect(get().serverSearchStatus).toBe('Found 3 more on the server, in Inbox.');
  });

  // Breaks (live note 63): the automatic server search fails and the screen
  // only shows the button again, as if there was nothing more to find.
  it.each([
    ['main gives a reason', () => api.searchServer.mockResolvedValue({ success: false, error: 'The mail server is resting.' }), 'The mail server is resting.'],
    ['main gives none', () => api.searchServer.mockResolvedValue({ success: false }), 'Could not search the mail server. Try again.'],
    ['the call throws', () => api.searchServer.mockRejectedValue(new Error('SEARCH_FAILED')), 'Could not search the mail server. Try again.'],
  ])('says it failed when %s, without being asked to search the server', async (_name, fail, text) => {
    fail();
    api.search.mockResolvedValue({ success: true, data: rows(1), range: inInbox });
    api.searchCount.mockResolvedValue({ success: true, data: 1 });
    const { get } = harness();
    await get().search('invoice', { folderId: 'inbox' });
    expect(get()).toMatchObject({ serverSearchStatus: text, searchingServer: false, searchError: null });
    // The local results stay, and the button can try again.
    expect(get().searchResults).toHaveLength(1);
    api.searchServer.mockResolvedValue(nothingNew);
    await get().searchServer();
    expect(get().serverSearchStatus).toBe('Nothing more on the server, in Inbox.');
  });

  // Breaks: the answer for the search before is written under the new one, or the
  // new one is left saying "Searching…" for ever.
  it.each([
    ['answer', () => serverFound({ matched: 5, inserted: 5, emailIds: ['e1'] })],
    // Main refuses instead of throwing: its sentence is about the old search too.
    ['refusal', () => ({ success: false, error: 'The mail server is resting.' })],
    ['failure', () => { throw new Error('SEARCH_FAILED'); }],
  ])('ignores the late %s of a search that was replaced', async (_name, end) => {
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => { finish = resolve; });
    api.search.mockResolvedValue({ success: true, data: rows(1), range: inInbox });
    api.searchCount.mockResolvedValue({ success: true, data: 1 });
    api.searchServer.mockImplementationOnce(async () => { await waiting; return end(); });
    const { get } = harness();
    const first = get().search('invoice', { folderId: 'inbox' });
    await vi.waitFor(() => expect(api.searchServer).toHaveBeenCalledOnce());
    await get().search('budget', { folderId: 'inbox' });
    const pages = api.search.mock.calls.length;
    finish();
    await first;
    expect(api.search).toHaveBeenCalledTimes(pages);
    expect(get()).toMatchObject({ searchQuery: 'budget', searchingServer: false, serverSearchStatus: 'Nothing more on the server, in Inbox.' });
  });

  describe('with all mail chosen', () => {
    const REISEN = { id: 'reisen', path: 'Reisen', name: 'Reisen', specialUse: null };
    const KUNDEN = { id: 'kunden', path: 'Kunden & Co', name: 'Kunden & Co', specialUse: null };
    const everywhere: SearchRange = { kind: 'mailbox', servers: [INBOX, REISEN, KUNDEN] };
    const askedFolders = () => api.searchServer.mock.calls.map(([params]) => params.folderId);
    /** Nothing here at first; the server has one email in Reisen, and it is listed once downloaded. */
    const mailIn = (folder: string, id = 'e9') => {
      let here = 0;
      api.search.mockImplementation(async () => ({ success: true, data: rows(here, 9), range: everywhere }));
      api.searchCount.mockImplementation(async () => ({ success: true, data: here }));
      api.searchServer.mockImplementation(async ({ folderId }) => {
        if (folderId !== folder) return nothingNew;
        here = 1;
        return serverFound({ matched: 1, inserted: 1, emailIds: [id] });
      });
    };
    const searched = async (state: Record<string, unknown> = {}) => {
      const store = harness({ folders: [INBOX, SENT, REISEN, KUNDEN], ...state });
      await store.get().search('zwergplanet', { folderId: 'inbox' });
      return store;
    };

    // THE regression (LT-074): the mail is in a folder that is not kept on this
    // computer, and "Search server" with "All mail" looks in the Inbox only.
    it('asks about every folder in turn, and lists what one of them has', async () => {
      mailIn('reisen');
      const { get } = await searched();
      // By itself a search asks about one folder, and says that the others are left.
      expect(askedFolders()).toEqual(['inbox']);
      expect(get().serverSearchStatus).toBe('Nothing more on the server, in Inbox. The other 2 folders were not searched there.');
      await get().searchServer();
      expect(askedFolders()).toEqual(['inbox', 'reisen', 'kunden']);
      expect(get().searchResults.map((email: { id: string }) => email.id)).toEqual(['e9']);
      expect(get()).toMatchObject({ searchTotal: 1, serverSearchStatus: 'Found 1 more on the server, in Reisen.', searchingServer: false, serverSearchStep: null });
      expect(api.search.mock.lastCall![0]).toMatchObject({ serverMatchIds: ['e9'] });
      // With every folder looked at, another press looks at all of them again, further back.
      await get().searchServer();
      expect(askedFolders().slice(3)).toEqual(['inbox', 'reisen', 'kunden']);
      expect(api.searchServer.mock.lastCall![0].maxFetch).toBe(400);
    });

    // Breaks: one folder that cannot be opened ends the search, or nobody is told
    // that it was left out.
    it('goes on past a folder that fails, says so, and asks about it again', async () => {
      mailIn('kunden');
      const answer = api.searchServer.getMockImplementation()!;
      let broken = true;
      api.searchServer.mockImplementation(async (params) => (params.folderId === 'reisen' && broken ? { success: false, error: 'No such folder.' } : answer(params)));
      const { get } = await searched();
      await get().searchServer();
      expect(get().serverSearchStatus).toBe('Found 1 more on the server, in Kunden & Co. 1 folder could not be searched.');
      broken = false;
      await get().searchServer();
      expect(askedFolders()).toEqual(['inbox', 'reisen', 'kunden', 'reisen']);
      expect(get().serverSearchStatus).toBe('Nothing more on the server, in all mail.');
    });

    // Breaks: with no connection every folder is waited for in turn, and the
    // screen then says "nothing more" about mail nobody looked for.
    it('stops when the server does not answer at all, and says why', async () => {
      api.search.mockResolvedValue({ success: true, data: [], range: everywhere });
      api.searchCount.mockResolvedValue({ success: true, data: 0 });
      api.searchServer.mockResolvedValue({ success: false, error: 'The mail server is resting.' });
      const servers = [INBOX, SENT, REISEN, KUNDEN];
      api.search.mockResolvedValue({ success: true, data: [], range: { kind: 'mailbox', servers } });
      const { get } = await searched();
      expect(get().serverSearchStatus).toBe('The mail server is resting.');
      await get().searchServer();
      expect(askedFolders()).toEqual(['inbox', 'sent', 'reisen']);
      expect(get()).toMatchObject({ serverSearchStatus: 'The mail server is resting.', searchingServer: false, serverSearchStep: null });
    });

    // Breaks: the search is changed while the third of twenty folders is asked,
    // and the other seventeen are still searched for the old words.
    it('asks about no further folder once the search was changed', async () => {
      mailIn('nowhere');
      const { get } = await searched();
      let finish!: () => void;
      api.searchServer.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(serverFound({ inserted: 1 })); }));
      const running = get().searchServer();
      await vi.waitFor(() => expect(get().serverSearchStep).toEqual({ folder: 'Reisen', at: 1, of: 2 }));
      get().clearSearch();
      finish();
      await running;
      expect(askedFolders()).toEqual(['inbox', 'reisen']);
      expect(get()).toMatchObject({ searchQuery: '', searchingServer: false, serverSearchStep: null, serverSearchStatus: null });
    });

    // Breaks: the count of the results fails after a folder brought mail, and the
    // folders after it are not asked.
    it('goes on when the results cannot be counted', async () => {
      mailIn('reisen');
      const { get } = await searched();
      api.searchCount.mockRejectedValue(new Error('busy'));
      await get().searchServer();
      expect(askedFolders()).toEqual(['inbox', 'reisen', 'kunden']);
      expect(get().serverSearchStatus).toBe('Found 1 more on the server, in Reisen.');
    });

    // The words hold nothing a server can search for: it says so for every folder, so one answer is enough.
    it('stops when the server has nothing to search for', async () => {
      mailIn('nowhere');
      const { get } = await searched();
      api.searchServer.mockResolvedValue(serverFound({ skipped: true }));
      await get().searchServer();
      expect(askedFolders()).toEqual(['inbox', 'reisen']);
      expect(get().serverSearchStatus).toBeNull();
    });
  });

  // Breaks: a mistyped folder name searches the Inbox on the server instead.
  it('does not run for a folder or label that does not exist', async () => {
    api.search.mockResolvedValue({ success: true, data: [], range: { kind: 'folder', folder: INBOX, unknown: ['Projekt'] } });
    api.searchCount.mockResolvedValue({ success: true, data: 0 });
    const { get } = harness();
    await get().search('in:Projekt invoice', { folderId: 'inbox' });
    expect(api.searchServer).not.toHaveBeenCalled();
    expect(get().searchRange.unknown).toEqual(['Projekt']);
  });
});
