import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../../../packages/core/src/test-support/log-capture';
import { SYNC_PROGRESS_REFRESH_MS } from '../../../../../src/store/helpers';

// CategoryBadges owns a renderer-only cache the slice clears; stub it so the
// module graph under test stays free of IPC/DOM side effects.
vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({
  clearCategoryBadgeCache: vi.fn(),
}));
// The remote-image trust caches: only the "new mail → refresh the people you
// emailed" hook is the slice's business (asserted below).
vi.mock('../../../../../src/utils/remote-images', () => ({
  refreshEmailedAddresses: vi.fn(),
}));

// handleFoldersUpdated is the renderer half of the live-counter feature: a
// main-process "folder counts changed" signal (from the backfill/gap-drain
// schedulers), coalesced into the SAME flush window as IDLE events — but only
// for the ACTIVE account, since background accounts surface unread through a
// separate aggregate. We assert the gate and that it arms a single debounced
// flush, WITHOUT running the (heavy, IPC-driven) flush itself: fake timers let us
// observe the armed timer directly. Each test re-imports the module so the
// module-scoped coalescer batch starts fresh.

const loadSlice = async (getState: () => any) => {
  vi.resetModules();
  (globalThis as any).window = { electronAPI: {} }; // read lazily; the flush never runs here
  const mod = await import('../../../../../src/store/slices/sync-slice');
  // SliceCreator has Zustand's (set, get, store) shape; handleFoldersUpdated only
  // uses set + get, so a stub store api is fine.
  return mod.createSyncSlice(vi.fn(), getState, {} as any);
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers(); // drop the armed flush so it never fires against the mock get()
  vi.useRealTimers();
  delete (globalThis as any).window;
});

describe('handleFoldersUpdated (live sidebar counts)', () => {
  it('arms a coalesced flush for the active account', async () => {
    const slice = await loadSlice(() => ({ activeAccountId: 'A' }));
    slice.handleFoldersUpdated('A');
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });

  it('treats an undefined accountId as the active account', async () => {
    const slice = await loadSlice(() => ({ activeAccountId: 'A' }));
    slice.handleFoldersUpdated(undefined);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });

  it('ignores a background account — no flush armed (its unread is a separate aggregate)', async () => {
    const slice = await loadSlice(() => ({ activeAccountId: 'A' }));
    slice.handleFoldersUpdated('B');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('coalesces a burst of signals into a single timer', async () => {
    const slice = await loadSlice(() => ({ activeAccountId: 'A' }));
    slice.handleFoldersUpdated('A');
    slice.handleFoldersUpdated(undefined);
    slice.handleFoldersUpdated('A');
    expect(vi.getTimerCount()).toBe(1); // scheduleFlush clears+resets the one debounce timer
  });
});

// ---------------------------------------------------------------------------
// EXTERNAL (webmail / another device) flag changes must be instantly reactive.
//
// The field report this guards: "I put the unread filter on and see 30 mails,
// then mark 21 of them read in webmail — the rows stay and the counter still
// says 30." Two separate causes, both regression-tested below:
//
//  1. The count surfaces (account badges, All Inboxes, curated Starred /
//     Important tabs, AI-category chips) were gated on `sawNew`/`sawBackground`
//     only, so an active-account flag change moved NONE of them.
//  2. The visible list is a SERVER QUERY carrying the quick-filter, not a
//     client-side filter — so only RE-RUNNING it moves the filtered totals and
//     pulls up the still-matching rows sitting past the loaded page. Flag
//     changes never triggered that re-query (the flush logged `folders=[]`).
//
// These drive the real flush (fake timers + a mocked electronAPI) rather than
// just observing the armed timer, because the gates under test live in it.
// ---------------------------------------------------------------------------

interface FlushHarness {
  slice: any;
  state: any;
  sets: any[];
  emailGet: any;
}

/** Boot the slice with a full-enough store stub and a mocked emails.get IPC. */
const loadFlushHarness = async (overrides: Record<string, any> = {}): Promise<FlushHarness> => {
  vi.resetModules();
  const sets: any[] = [];
  const emailGet = vi.fn(async (id: string) => ({
    success: true,
    data: { id, threadId: `t-${id}`, tags: ['inbox'], isRead: true },
  }));
  (globalThis as any).window = { electronAPI: { emails: { get: emailGet } } };

  const state: any = {
    activeAccountId: 'A',
    // Flat INBOX view holding one row, so a flag change on 'e1' is "visible".
    folders: [{ id: 'f-inbox', path: 'INBOX' }],
    selectedFolderId: 'f-inbox',
    selectedVirtualFolder: null,
    viewingAICategory: null,
    activeInboxFilter: null,
    inboxType: 'default',
    inboxSections: [],
    emails: [{ id: 'e1', threadId: 't-e1' }],
    sectionData: {},
    searchResults: [],
    // Every call the flush can make, all counted.
    refreshUnreadSummary: vi.fn(),
    refreshVirtualFolder: vi.fn(),
    loadFolders: vi.fn(async () => {}),
    refreshInboxView: vi.fn(async () => {}),
    loadAICategoryEmails: vi.fn(async () => {}),
    mergeNewEmails: vi.fn(async () => {}),
    fetchEmailBody: vi.fn(),
    fetchBodiesForVisibleEmails: vi.fn(),
    noteNewEmailForOpenThread: vi.fn(),
    // Both removed from the store: kept here as tripwires, so a flush that
    // calls either again fails the test below.
    processRecentEmailsForSignatures: vi.fn(async () => {}),
    autoExtractRecentConversations: vi.fn(async () => {}),
    ...overrides,
  };

  const mod = await import('../../../../../src/store/slices/sync-slice');
  const set = (patch: any) => {
    sets.push(patch);
    Object.assign(state, patch);
  };
  const slice = mod.createSyncSlice(set as any, (() => state) as any, {} as any);
  return { slice, state, sets, emailGet };
};

/** Let the debounce fire and the flush's awaited IPC settle. */
const runFlush = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(1_200);
};

describe('flushRealtimeBatch — search conversation totals after deletion', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const rows = [
    { id: 'first-member', threadId: 'shared-thread', accountId: 'A' },
    { id: 'second-member', threadId: 'shared-thread', accountId: 'A' },
    { id: 'other-thread', threadId: 'another-thread', accountId: 'A' },
  ];

  it('removes a matching message while keeping the total until its final thread member disappears', async () => {
    const h = await loadFlushHarness({ emails: [], searchQuery: 'is:unread', searchResults: rows, searchTotal: 2, pendingThreadEmailIds: [] });
    h.slice.handleRealtimeEvent({ type: 'deleted', accountId: 'A', emailId: 'first-member', folderPath: 'INBOX' });
    await runFlush();

    expect(h.state.searchResults.map((row: any) => row.id)).toEqual(['second-member', 'other-thread']);
    expect(h.state.searchTotal).toBe(2);
    // No flat/section/banner row changed: a zero conversation delta must still
    // write the filtered search message array.
    expect(h.sets.some((patch) => patch.searchResults?.length === 2)).toBe(true);

    h.slice.handleRealtimeEvent({ type: 'deleted', accountId: 'A', emailId: 'second-member', folderPath: 'INBOX' });
    await runFlush();
    expect(h.state.searchResults.map((row: any) => row.id)).toEqual(['other-thread']);
    expect(h.state.searchTotal).toBe(1);
  });

  it('subtracts one conversation for several of its messages deleted in the same flush', async () => {
    const h = await loadFlushHarness({ emails: [], searchQuery: 'is:unread', searchResults: rows, searchTotal: 2, pendingThreadEmailIds: [] });
    h.slice.handleRealtimeEvent({ type: 'deleted', accountId: 'A', emailId: 'first-member', folderPath: 'INBOX' });
    h.slice.handleRealtimeEvent({ type: 'deleted', accountId: 'A', emailId: 'second-member', folderPath: 'INBOX' });
    await runFlush();

    expect(h.state.searchResults.map((row: any) => row.id)).toEqual(['other-thread']);
    expect(h.state.searchTotal).toBe(1);
  });

  it('counts same-named threads in separate accounts independently', async () => {
    const h = await loadFlushHarness({
      emails: [], searchQuery: 'is:unread', searchTotal: 3, pendingThreadEmailIds: [],
      searchResults: rows.map((row) => row.id === 'second-member' ? { ...row, accountId: 'B' } : row),
    });
    h.slice.handleRealtimeEvent({ type: 'deleted', accountId: 'A', emailId: 'first-member', folderPath: 'INBOX' });
    await runFlush();

    expect(h.state.searchResults.map((row: any) => row.id)).toEqual(['second-member', 'other-thread']);
    expect(h.state.searchTotal).toBe(2);
  });
});

describe('flushRealtimeBatch — external flag changes (webmail read / star)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Regression: the counters didn't budge. An active-account flag change must
  // move the account/unified unread badges, exactly like an arrival does.
  it('refreshes the unread summary on an active-account flag change', async () => {
    const h = await loadFlushHarness();
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'A', emailId: 'e1', folderPath: 'INBOX' });
    await runFlush();
    expect(h.state.refreshUnreadSummary).toHaveBeenCalledTimes(1);
    expect(h.state.loadFolders).toHaveBeenCalledTimes(1); // sidebar badges
  });

  // Breaks: Important, set in another mail app, is not on the row until the list is opened again;
  // or, in All Inboxes, not on the rows of the accounts that are not active.
  it.each(['A', 'B'])('has the category pills read again when marks changed on the server (account %s, A is active)', async (accountId) => {
    const h = await loadFlushHarness();
    const { clearCategoryBadgeCache } = await import('../../../../../src/components/email-list/CategoryBadges');
    vi.mocked(clearCategoryBadgeCache).mockClear();
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId, emailId: 'e1', folderPath: 'INBOX' });
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId, emailId: 'e2', folderPath: 'INBOX' });
    await runFlush();
    expect(clearCategoryBadgeCache).toHaveBeenCalledTimes(1);
  });

  // Breaks: All Inboxes asks the active account for a mail of another one: the
  // change made on the phone is not shown on its row, or the row loses its account.
  it('reads a changed row from the account it is of, whichever is active', async () => {
    const h = await loadFlushHarness({ selectedFolderId: null, selectedVirtualFolder: 'virtual-unified', searchQuery: 'invoice', emails: [],
      searchResults: [{ id: 'mine', threadId: 't', accountId: 'A' }, { id: 'theirs', threadId: 't', accountId: 'B' }] });
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'A', emailId: 'mine', folderPath: 'INBOX' });
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'B', emailId: 'theirs', folderPath: 'INBOX' });
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'B', emailId: 'not-on-screen', folderPath: 'INBOX' });
    await runFlush();
    expect(h.emailGet.mock.calls).toEqual([['mine', 'A'], ['theirs', 'B']]);
    expect(h.state.searchResults).toMatchObject([{ id: 'mine', accountId: 'A', isRead: true }, { id: 'theirs', accountId: 'B', isRead: true }]);
  });

  // Breaks: a reply in a conversation opened from All Inboxes is announced only
  // when it is the active account's.
  it('reports new mail of every account to the open conversation, and none that is gone again', async () => {
    const h = await loadFlushHarness({ pendingThreadEmailIds: [], threadEmails: [] });
    h.slice.handleRealtimeEvent({ type: 'new', accountId: 'A', emailId: 'mine', folderPath: 'INBOX' });
    h.slice.handleRealtimeEvent({ type: 'new', accountId: 'B', emailId: 'theirs', folderPath: 'INBOX' });
    h.slice.handleRealtimeEvent({ type: 'new', accountId: 'B', emailId: 'gone', folderPath: 'INBOX' });
    h.slice.handleRealtimeEvent({ type: 'deleted', accountId: 'B', emailId: 'gone', folderPath: 'INBOX' });
    h.slice.handleRealtimeEvent({ type: 'new', accountId: 'B', folderPath: 'INBOX' });
    await runFlush();
    expect(h.state.noteNewEmailForOpenThread.mock.calls).toEqual([['mine'], ['theirs', 'B']]);
  });

  // Regression: the rows AND the filtered totals. Re-running the folder's list
  // query is the only thing that drops now-read rows under the Unread filter
  // and pulls up still-unread rows from past the loaded page.
  it('re-runs the visible folder query when a row we hold changed', async () => {
    const h = await loadFlushHarness();
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'A', emailId: 'e1', folderPath: 'INBOX' });
    await runFlush();
    expect(h.state.refreshInboxView).toHaveBeenCalledTimes(1);
  });

  // Regression: a change to a row beyond the loaded page still moves a FILTERED
  // view's totals ("30 of 30" over 9 rows), so the query must re-run even though
  // nothing on screen changed.
  it('re-runs the query for an off-page change while a quick-filter is active', async () => {
    const h = await loadFlushHarness({ activeInboxFilter: { isRead: false } });
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'A', emailId: 'off-page', folderPath: 'INBOX' });
    await runFlush();
    expect(h.state.refreshInboxView).toHaveBeenCalledTimes(1);
  });

  // The other side of that gate: with NO filter, a change to a row we don't
  // hold cannot alter the view, so we must not pay for a re-query — while the
  // badges (which do count it) still refresh.
  it('skips the re-query for an off-page change with no filter, but still refreshes badges', async () => {
    const h = await loadFlushHarness();
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'A', emailId: 'off-page', folderPath: 'INBOX' });
    await runFlush();
    expect(h.state.refreshInboxView).not.toHaveBeenCalled();
    expect(h.state.refreshUnreadSummary).toHaveBeenCalledTimes(1);
  });

  // Regression: an unstar in webmail must leave the Starred tab immediately.
  it('refreshes the curated Starred tab', async () => {
    const h = await loadFlushHarness({ selectedVirtualFolder: 'virtual-starred' });
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'A', emailId: 'e1', folderPath: 'INBOX' });
    await runFlush();
    expect(h.state.refreshVirtualFolder).toHaveBeenCalledWith('starred');
  });

  // Breaks: All Inboxes keeps old rows and counts until it is opened again after
  // mail is read, starred, deleted or arrives in one of the other accounts. One
  // read per window, whatever the window held.
  it.each([
    ['new mail', (h: FlushHarness) => h.slice.handleRealtimeEvent({ type: 'new', accountId: 'B', emailId: 'x1', folderPath: 'INBOX' })],
    ['a flag change', (h: FlushHarness) => h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'B', emailId: 'x1', folderPath: 'INBOX' })],
    ['a deletion', (h: FlushHarness) => h.slice.handleRealtimeEvent({ type: 'deleted', accountId: 'B', emailId: 'x1', folderPath: 'INBOX' })],
    ['an INBOX main reconciled', (h: FlushHarness) => h.slice.handleFoldersUpdated('B', 'INBOX')],
  ])('re-reads All Inboxes once for %s of a background account', async (_name, happen) => {
    const h = await loadFlushHarness({ selectedFolderId: null, selectedVirtualFolder: 'virtual-unified', pendingThreadEmailIds: [] });
    happen(h);
    happen(h);
    await runFlush();
    expect(h.state.refreshInboxView).toHaveBeenCalledTimes(1);
  });

  // Breaks: one of the two inboxes follows a change that the other shows only
  // after a restart: a reply sent from the phone, mail past the loaded rows that
  // moved to another section, a deletion whose folder the server did not name.
  describe.each([
    ['Inbox', {}],
    ['All Inboxes', { selectedFolderId: null, selectedVirtualFolder: 'virtual-unified' }],
  ])('what %s follows of the active account', (_view, open) => {
    const SECTIONS = { inboxType: 'priority_first', inboxSections: [{ id: 'section-1', filter: 'important_unread' }] };
    const FOLDERS = [{ id: 'f-inbox', path: 'INBOX' }, { id: 'f-sent', path: 'Gesendet', specialUse: '\\Sent' }, { id: 'f-archive', path: 'Archive' }];
    it.each<[string, number, Record<string, unknown>, Record<string, any>]>([
      ['a flag change', 1, {}, { type: 'flagsChanged', emailId: 'e1', folderPath: 'INBOX' }],
      ['a flag change past the loaded rows, in sections', 1, SECTIONS, { type: 'flagsChanged', emailId: 'off-page', folderPath: 'INBOX' }],
      ['a flag change past the loaded rows, in one list', 0, {}, { type: 'flagsChanged', emailId: 'off-page', folderPath: 'INBOX' }],
      ['new mail', 1, {}, { type: 'new', emailId: 'n1', folderPath: 'INBOX' }],
      ['new mail in Sent', 1, {}, { type: 'new', emailId: 'n1', folderPath: 'Gesendet' }],
      ['new mail in a folder that is not named', 1, {}, { type: 'new', emailId: 'n1' }],
      ['new mail in another folder', 0, {}, { type: 'new', emailId: 'n1', folderPath: 'Archive' }],
      ['a deletion', 1, {}, { type: 'deleted', emailId: 'e1', folderPath: 'INBOX' }],
      ['a deletion in a folder that is not named', 1, {}, { type: 'deleted', emailId: 'off-page' }],
      ['an INBOX main reconciled', 1, {}, { updated: 'INBOX' }],
      ['a Sent folder main downloaded', 1, {}, { updated: 'Gesendet' }],
      ['another folder main reconciled', 0, {}, { updated: 'Archive' }],
    ])('%s: %i read', async (_name, reads, type, event) => {
      const h = await loadFlushHarness({ folders: FOLDERS, pendingThreadEmailIds: [], ...type, ...open });
      for (let twice = 0; twice < 2; twice++) {
        if ('updated' in event) h.slice.handleFoldersUpdated('A', event.updated);
        else h.slice.handleRealtimeEvent({ accountId: 'A', ...event });
      }
      await runFlush();
      expect(h.state.refreshInboxView).toHaveBeenCalledTimes(reads);
    });
  });

  // Breaks: every sweep of a background account's Archive or Sent re-reads All
  // Inboxes, or clears a category the reader has open over it.
  it('leaves All Inboxes alone for another folder of a background account, and a category open over it', async () => {
    const h = await loadFlushHarness({ selectedFolderId: null, selectedVirtualFolder: 'virtual-unified' });
    h.slice.handleFoldersUpdated('B', 'Archive');
    h.slice.handleFoldersUpdated('B');
    await runFlush();
    h.state.viewingAICategory = 'invoice';
    h.slice.handleRealtimeEvent({ type: 'new', accountId: 'B', emailId: 'x1', folderPath: 'INBOX' });
    await runFlush();
    expect(h.state.refreshInboxView).not.toHaveBeenCalled();
  });

  // Breaks: a mail of another account is filed as spam, or wakes from its snooze, and the
  // number of All Inboxes and that account's unread mark stay as they were until
  // something else happens there.
  it('counts a background account again when main corrected its INBOX, without reading All Inboxes', async () => {
    const h = await loadFlushHarness({ selectedFolderId: null, selectedVirtualFolder: 'virtual-unified' });
    h.slice.handleFoldersUpdated('B', undefined, ['Archive']);
    await runFlush();
    expect(h.state.refreshUnreadSummary).not.toHaveBeenCalled();
    h.slice.handleFoldersUpdated('B', undefined, ['Archive', 'INBOX']);
    await runFlush();
    expect(h.state.refreshUnreadSummary).toHaveBeenCalledOnce();
    expect(h.state.refreshInboxView).not.toHaveBeenCalled();
    expect(h.state.loadFolders).not.toHaveBeenCalled();
  });

  // Breaks: an ordinary folder stops following its own mail.
  it('re-runs the query of an ordinary folder that is open', async () => {
    const h = await loadFlushHarness({ folders: [{ id: 'f-inbox', path: 'INBOX' }, { id: 'f-work', path: 'Work' }], selectedFolderId: 'f-work' });
    h.slice.handleFoldersUpdated('A', 'Work');
    await runFlush();
    expect(h.state.refreshInboxView).toHaveBeenCalledTimes(1);
  });

  // Breaks: "I move a mail into a label/folder with a filter, open it, and the
  // list says 2 while three are there": a page and the number above it stay as
  // they were when the list was opened. One read per window, for every list that
  // is no inbox; another folder's or another account's change reads nothing.
  describe.each<[string, Record<string, unknown>, boolean]>([
    ['a folder', { selectedFolderId: 'f-work' }, false],
    ['All Email', { selectedFolderId: null, selectedVirtualFolder: 'virtual-all' }, true],
    ['Starred', { selectedFolderId: null, selectedVirtualFolder: 'virtual-starred' }, true],
    ['Important', { selectedFolderId: null, selectedVirtualFolder: 'virtual-important' }, true],
    ['a label', { selectedFolderId: null, selectedVirtualFolder: 'label:Bills' }, true],
    ['Snoozed', { selectedFolderId: null, viewingSnoozed: true }, true],
  ])('what %s follows', (_view, open, acrossFolders) => {
    const FOLDERS = [{ id: 'f-inbox', path: 'INBOX' }, { id: 'f-work', path: 'Work' }, { id: 'f-archive', path: 'Archive' }];
    const reads = (h: FlushHarness) => h.state.refreshInboxView.mock.calls.length + h.state.refreshVirtualFolder.mock.calls.length;
    it.each<[string, boolean, (h: FlushHarness) => void]>([
      ['new mail in it', true, (h) => h.slice.handleRealtimeEvent({ type: 'new', accountId: 'A', emailId: 'n1', folderPath: 'Work' })],
      // A filter files mail by the time the window is over: the event names INBOX.
      ['new mail a filter can have put in it', true, (h) => h.slice.handleRealtimeEvent({ type: 'new', accountId: 'A', emailId: 'n1', folderPath: 'INBOX' })],
      ['mail deleted elsewhere', true, (h) => h.slice.handleRealtimeEvent({ type: 'deleted', accountId: 'A', emailId: 'e1', folderPath: 'Work' })],
      ['a deletion in a folder that is not named', true, (h) => h.slice.handleRealtimeEvent({ type: 'deleted', accountId: 'A', emailId: 'x' })],
      ['a flag changed on a row it shows', true, (h) => h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'A', emailId: 'e1', folderPath: 'Work' })],
      ['the folder main reconciled', true, (h) => h.slice.handleFoldersUpdated('A', 'Work')],
      ['another folder main reconciled', acrossFolders, (h) => h.slice.handleFoldersUpdated('A', 'Archive')],
      ['numbers main counted again for it', !acrossFolders, (h) => h.slice.handleFoldersUpdated('A', undefined, ['Work'])],
      ['numbers main counted again for another folder', false, (h) => h.slice.handleFoldersUpdated('A', undefined, ['Archive'])],
      ['mail of another account', false, (h) => h.slice.handleFoldersUpdated('B', 'Work')],
    ])('%s', async (_name, read, happen) => {
      const h = await loadFlushHarness({ folders: FOLDERS, pendingThreadEmailIds: [], ...open });
      happen(h);
      happen(h);
      await runFlush();
      expect(reads(h)).toBe(read ? 1 : 0);
    });
  });

  // Breaks: main says which folders it counted again and nobody listens to that
  // part, so the open folder misses what a filter or the spam check put in it.
  it('hears from main which folders were counted again', async () => {
    const h = await loadFlushHarness({ folders: [{ id: 'f-work', path: 'Work' }], selectedFolderId: 'f-work' });
    h.state.handleFoldersUpdated = h.slice.handleFoldersUpdated;
    let say = (_info: unknown) => { /* set below */ };
    (window.electronAPI as any).imap = {
      removeRealtimeEventListener: vi.fn(), onRealtimeEvent: vi.fn(), removeFoldersUpdatedListener: vi.fn(),
      onFoldersUpdated: (listener: typeof say) => { say = listener; }, startIdle: vi.fn(async () => ({ success: false })),
    };
    await h.slice.startIdle('INBOX');
    say({ accountId: 'A', countedFolders: ['Archive'] });
    await runFlush();
    expect(h.state.refreshInboxView).not.toHaveBeenCalled();
    say({ accountId: 'A', countedFolders: ['Work'] });
    await runFlush();
    expect(h.state.refreshInboxView).toHaveBeenCalledOnce();
  });

  // Regression: the AI-category chips carry their own counts and went stale.
  it('invalidates the AI-category counts', async () => {
    const h = await loadFlushHarness({ viewingAICategory: 'needs-response' });
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'A', emailId: 'e1', folderPath: 'INBOX' });
    await runFlush();
    expect(h.sets.some((p) => typeof p.aiCategoryCountsLastUpdate === 'number')).toBe(true);
  });

  // Regression: the sectioned inbox renders from `sectionData`, so a plain
  // mergeNewEmails is a no-op there — the section totals are what the user sees.
  it('re-reads the inbox (not the flat list) for a sectioned inbox', async () => {
    const h = await loadFlushHarness({ inboxType: 'important_first', inboxSections: [{ id: 's1' }] });
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'A', emailId: 'e1', folderPath: 'INBOX' });
    await runFlush();
    expect(h.state.refreshInboxView).toHaveBeenCalledTimes(1);
    expect(h.state.mergeNewEmails).not.toHaveBeenCalled();
  });

  // Multi-account: a flag change on a BACKGROUND account must move the shared
  // badges but never touch the active account's list.
  it('moves badges only for a background-account flag change', async () => {
    const h = await loadFlushHarness();
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'B', emailId: 'x1', folderPath: 'INBOX' });
    await runFlush();
    expect(h.state.refreshUnreadSummary).toHaveBeenCalledTimes(1);
    expect(h.state.refreshInboxView).not.toHaveBeenCalled();
  });

  // Transient failure path: the per-row IPC read fails (connection blip). The
  // flush must still refresh the filtered view and the badges, not abort — the
  // row read is an optimisation, the query re-run is the correctness fix.
  it('still refreshes the view and badges when the row re-read fails', async () => {
    const h = await loadFlushHarness({ activeInboxFilter: { isRead: false } });
    h.emailGet.mockRejectedValue(new Error('IPC blip'));
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'A', emailId: 'e1', folderPath: 'INBOX' });
    await runFlush();
    expect(h.state.refreshInboxView).toHaveBeenCalledTimes(1);
    expect(h.state.refreshUnreadSummary).toHaveBeenCalledTimes(1);
  });

  // Coalescing invariant: 21 mails read in webmail is 21 events but must cost
  // ONE badge refresh and ONE query re-run per folder, not 21 of each.
  it('coalesces a burst of flag events into one refresh per surface', async () => {
    const h = await loadFlushHarness();
    for (let i = 0; i < 21; i++) {
      h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'A', emailId: 'e1', folderPath: 'INBOX' });
    }
    await runFlush();
    expect(h.state.refreshUnreadSummary).toHaveBeenCalledTimes(1);
    expect(h.state.refreshInboxView).toHaveBeenCalledTimes(1);
  });

  // Idempotent re-run: a second window with nothing queued must be a no-op —
  // no repeat IPC storm after the batch has been drained.
  it('does nothing on a second flush window with an empty batch', async () => {
    const h = await loadFlushHarness();
    h.slice.handleRealtimeEvent({ type: 'flagsChanged', accountId: 'A', emailId: 'e1', folderPath: 'INBOX' });
    await runFlush();
    const callsAfterFirst = h.state.refreshUnreadSummary.mock.calls.length;
    await runFlush();
    expect(h.state.refreshUnreadSummary.mock.calls.length).toBe(callsAfterFirst);
  });

  // Regression: the non-INBOX sweep reconciles flags with NO per-email events
  // (IDLE watches INBOX only), so `folders:updated` naming a folder is the ONLY
  // signal that folder's rows moved — it must always re-run that folder's query,
  // with or without a filter, held rows or not.
  it('re-runs the query for a folder main-process reconciled (folders:updated)', async () => {
    const h = await loadFlushHarness();
    h.slice.handleFoldersUpdated('A', 'INBOX');
    await runFlush();
    expect(h.state.refreshInboxView).toHaveBeenCalledTimes(1);
    expect(h.state.loadFolders).toHaveBeenCalledTimes(1);
  });

  // One background path for the chat view's AI split: main's first-split
  // scheduler nominates threads per account. The flush used to start a second,
  // renderer-side extraction pass on every active-account arrival (whole
  // threads, active account only), and a signature check that sent each new
  // email's HTML to the AI provider and used nothing of the answer. A flush now
  // starts no AI work at all.
  it('starts no conversation extraction and no signature check when new mail arrives', async () => {
    const h = await loadFlushHarness();
    h.slice.handleRealtimeEvent({ type: 'new', accountId: 'A', emailId: 'n1', folderPath: 'INBOX' });
    await runFlush();
    expect(h.state.processRecentEmailsForSignatures).not.toHaveBeenCalled();
    expect(h.state.autoExtractRecentConversations).not.toHaveBeenCalled();
  });

  // Breaks: every sync sends the newest mail to the AI provider again, for a
  // signature check whose answer nothing used.
  it('starts no signature check after a sync', async () => {
    const h = await loadFlushHarness({
      syncing: false, syncingFolders: new Set(), idleActive: false, _reloadCurrentView: vi.fn(async () => {}), noteSyncOk: vi.fn(), startAutoAICategorization: vi.fn(), startIdle: vi.fn(async () => {}),
    });
    const downloadBodies = vi.fn(async () => ({ success: true }));
    Object.assign((globalThis as any).window.electronAPI, { imap: { sync: vi.fn(async () => ({ success: true })) } });
    Object.assign((globalThis as any).window.electronAPI.emails, { downloadBodies });
    await h.slice.syncEmails();
    // The sync really got past the point where the check used to start.
    expect(downloadBodies).toHaveBeenCalledTimes(1);
    expect(h.state.processRecentEmailsForSignatures).not.toHaveBeenCalled();
  });

  // Breaks (LT-039): the first Inbox of a new account shows no preview line until the user
  // goes to another folder and back; or the list of an account opened meanwhile is read for
  // the one that was left, or read again after every sync that brought nothing.
  it.each([
    ['texts came', { success: true, data: { downloaded: 12 } }, 'A', 2],
    ['none came', { success: true, data: { downloaded: 0 } }, 'A', 1],
    ['it failed', { success: false, error: 'x' }, 'A', 1],
    ['it threw', null, 'A', 1],
    ['another account is open by now', { success: true, data: { downloaded: 12 } }, 'B', 1],
  ])('reads the open list again after the texts of a sync are stored: %s', async (_name, answer, openNow, reads) => {
    const reload = vi.fn(async () => {});
    const h = await loadFlushHarness({
      syncing: false, syncingFolders: new Set(), idleActive: false, _reloadCurrentView: reload, noteSyncOk: vi.fn(), startAutoAICategorization: vi.fn(), startIdle: vi.fn(async () => {}),
    });
    let done: () => void = () => {};
    const stored = new Promise<void>((resolve) => { done = resolve; });
    Object.assign((globalThis as any).window.electronAPI, { imap: { sync: vi.fn(async () => ({ success: true })) } });
    Object.assign((globalThis as any).window.electronAPI.emails, { downloadBodies: async () => { await stored; if (!answer) throw new Error('gone'); return answer; } });
    await h.slice.syncEmails();
    expect(reload).toHaveBeenCalledTimes(1);
    h.state.activeAccountId = openNow;
    done();
    await vi.advanceTimersByTimeAsync(0);
    expect(reload).toHaveBeenCalledTimes(reads);
  });

  // The signal is also sent without a folder (pure count change from the
  // backfill schedulers) — that must reload badges only, never re-query lists.
  it('reloads badges only when folders:updated names no folder', async () => {
    const h = await loadFlushHarness();
    h.slice.handleFoldersUpdated('A');
    await runFlush();
    expect(h.state.loadFolders).toHaveBeenCalledTimes(1);
    expect(h.state.refreshInboxView).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// PROGRESSIVE FILL during a sync.
//
// `syncEmails` refreshes the view only once the WHOLE sync resolves — INBOX,
// Sent and Starred, each to the per-folder cap. On a first-run account (or one
// whose cache is being rebuilt) that is minutes of an empty list sitting next
// to a sidebar already counting mail that is in the DB. The engine reports
// progress after each batch is COMMITTED, so every tick is a chance to show
// what has landed; handleSyncProgress turns those ticks into a throttled
// refresh of whatever the user is actually looking at.
// ---------------------------------------------------------------------------

const loadSliceWithSet = async (getState: () => any) => {
  vi.resetModules();
  (globalThis as any).window = { electronAPI: {} };
  const mod = await import('../../../../../src/store/slices/sync-slice');
  const set = vi.fn();
  return { slice: mod.createSyncSlice(set, getState, {} as any), set };
};

/** The inbox on screen — the refresh re-reads it. */
const flatInboxState = (overrides: Record<string, unknown> = {}) => {
  const refreshInboxView = vi.fn().mockResolvedValue(undefined);
  const state = {
    folders: [{ id: 'f-inbox', path: 'INBOX' }, { id: 'f-sent', path: '[Gmail]/Sent Mail' }],
    selectedFolderId: 'f-inbox',
    inboxType: 'default',
    inboxSections: [],
    refreshInboxView,
    // The real store always has this; a progress tick past the throttle re-reads
    // the folder list for its counts, so leaving it out would have every test in
    // here exercising the failure path instead of the one it is about.
    loadFolders: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return { state, refreshInboxView };
};

describe('handleSyncProgress (progressive fill during a sync)', () => {
  beforeEach(() => {
    // The gate compares against Date.now(); pin it so the throttle is exact.
    vi.setSystemTime(new Date('2026-09-09T12:00:00Z'));
  });

  // THE REGRESSION: the first committed batch must be on screen at once, not
  // after the whole multi-folder sync finishes.
  it('shows the first committed batch immediately', async () => {
    const { state, refreshInboxView } = flatInboxState();
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 50 } as never);

    expect(refreshInboxView).toHaveBeenCalledTimes(1);
  });

  // Breaks: ~500 batch ticks on a 25k first sync each re-query and re-render the
  // list — the progressive fill becomes a treadmill on the main thread.
  it('throttles the ticks that follow inside the window', async () => {
    const { state, refreshInboxView } = flatInboxState();
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 50 } as never);
    vi.advanceTimersByTime(SYNC_PROGRESS_REFRESH_MS - 1);
    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 100 } as never);

    expect(refreshInboxView).toHaveBeenCalledTimes(1);
  });

  // Breaks: only the first batch is ever shown and the list stops filling.
  it('refreshes again once the throttle window has passed', async () => {
    const { state, refreshInboxView } = flatInboxState();
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 50 } as never);
    vi.advanceTimersByTime(SYNC_PROGRESS_REFRESH_MS);
    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 100 } as never);

    expect(refreshInboxView).toHaveBeenCalledTimes(2);
  });

  // Breaks: a flags-only pass or an already-current folder ticks progress
  // without storing a row, and we pay for a reload that returns the same list.
  it('skips a tick that stored nothing', async () => {
    const { state, refreshInboxView } = flatInboxState();
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 50 } as never);
    vi.advanceTimersByTime(SYNC_PROGRESS_REFRESH_MS * 4);
    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 50 } as never);

    expect(refreshInboxView).toHaveBeenCalledTimes(1);
  });

  // Breaks: a parallel sync moves `currentFolder` between folders, so keying the
  // refresh off it drops every INBOX batch that lands while Sent is the folder
  // being named — the user watches an empty inbox fill nothing.
  it('refreshes the folder ON SCREEN, not the one the engine is reporting', async () => {
    const mergeNewEmails = vi.fn().mockResolvedValue(undefined);
    const { state } = flatInboxState({ folders: [{ id: 'f-work', path: 'Work' }], selectedFolderId: 'f-work', mergeNewEmails });
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ currentFolder: '[Gmail]/Sent Mail', messagesProcessed: 50 } as never);

    expect(mergeNewEmails).toHaveBeenCalledWith('f-work');
  });

  // Breaks: All Inboxes stays empty through a first sync, next to an Inbox that fills.
  it('fills All Inboxes too', async () => {
    const { state, refreshInboxView } = flatInboxState({ selectedFolderId: null, selectedVirtualFolder: 'virtual-unified' });
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 50 } as never);

    expect(refreshInboxView).toHaveBeenCalledTimes(1);
  });

  // Breaks: "All Email" / "Starred" have no selected folder, so a folder-keyed
  // refresh silently does nothing and those views never fill during a sync.
  it('fills a virtual view, which has no selected folder', async () => {
    const { state, refreshInboxView } = flatInboxState({ selectedFolderId: null, selectedVirtualFolder: 'virtual-all' });
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 50 } as never);

    expect(refreshInboxView).toHaveBeenCalledTimes(1);
  });

  // Breaks: the progress bar and the sync-status dot stop moving — the status
  // must be recorded on EVERY tick, including the ones we decline to refresh on.
  it('records the status even on a tick it does not refresh for', async () => {
    const { state } = flatInboxState();
    const { slice, set } = await loadSliceWithSet(() => state);
    const status = { currentFolder: 'INBOX', messagesProcessed: 50 } as never;

    slice.handleSyncProgress(status);
    slice.handleSyncProgress(status); // same count -> no refresh

    expect(set).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenLastCalledWith({ syncStatus: status });
  });

  // Breaks: the wasted reload on every renderer load. The engine's very first
  // tick of a sync reports a cumulative count of 0 — nothing has been stored, so
  // there is nothing to show, and the list must not be re-queried for it.
  it('does not refresh for the opening tick that has stored nothing', async () => {
    const { state, refreshInboxView } = flatInboxState();
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 0 } as never);

    expect(refreshInboxView).not.toHaveBeenCalled();
  });

  // Breaks: the FIRST batch of every sync after the first. The engine resets its
  // cumulative count to 0 per sync, so the gate has to adopt that reset — held
  // at the previous sync's total instead, the next sync's batches all read as
  // "no progress" until they exceeded it, and a 40-message second sync behind a
  // 25,000-message first one would never show anything at all.
  it('keeps filling after the count resets for a new sync', async () => {
    const { state, refreshInboxView } = flatInboxState();
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 25_000 } as never);
    vi.advanceTimersByTime(SYNC_PROGRESS_REFRESH_MS);
    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 0 } as never); // new sync
    vi.advanceTimersByTime(SYNC_PROGRESS_REFRESH_MS);
    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 40 } as never);

    // The reset itself stored nothing; the batch behind it did.
    expect(refreshInboxView).toHaveBeenCalledTimes(2);
  });

  // Breaks: a malformed status from an older main process throws inside the IPC
  // listener, and every later tick — the whole progressive fill — is lost.
  it('survives a status with no progress figure', async () => {
    const { state, refreshInboxView } = flatInboxState();
    const { slice } = await loadSliceWithSet(() => state);

    expect(() => slice.handleSyncProgress({} as never)).not.toThrow();
    expect(refreshInboxView).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// handleSyncProgress — showing the FOLDER LIST mid-sync.
//
// The field report this guards: connect a fresh account and the sidebar says
// "No folders yet. Click sync below to fetch emails." while the footer counts
// "5/6 folders (22%)" and the list says "Select a folder to view emails". The
// renderer lists folders once, in doConnect, BEFORE the sync starts — and the
// main process writes the folder list at the top of the sync. On a first-run
// account the pre-sync read finds an empty table, so nothing is on screen for
// the whole first sync no matter how much mail lands in the DB.
// ---------------------------------------------------------------------------
describe('handleSyncProgress (showing folders mid-sync)', () => {
  /** A renderer that has NOT got a folder list yet — the first-run shape. */
  const emptySidebarState = (overrides: Record<string, unknown> = {}) => {
    const loadFolders = vi.fn().mockResolvedValue(undefined);
    const state: Record<string, any> = {
      folders: [],
      selectedFolderId: null,
      inboxType: 'default',
      inboxSections: [],
      mergeNewEmails: vi.fn().mockResolvedValue(undefined),
      loadFolders,
      ...overrides,
    };
    return { state, loadFolders };
  };

  /**
   * The adoption is fire-and-forget, so let its `await get().loadFolders()`
   * settle and its in-flight guard clear. Microtasks only — the suite runs on
   * fake timers, and nothing here is on a timer.
   */
  const settleAdoption = () => Promise.resolve().then(() => {}).then(() => {});

  // THE REGRESSION: an empty sidebar for the whole first sync. The tick that
  // first reports a folder count is the moment the list can be shown.
  it('loads the folder list on the first tick that reports one', async () => {
    const { state, loadFolders } = emptySidebarState();
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ foldersTotal: 6, messagesProcessed: 0 } as never);

    expect(loadFolders).toHaveBeenCalledTimes(1);
  });

  // Breaks: the adoption must NOT ride the progressive-fill gate. The tick that
  // first carries a folder count has stored no messages yet, so the gate
  // rejects it — and gating the folder load on it would put the sidebar back to
  // waiting for the first committed batch.
  it('shows folders on a tick that has stored no mail yet', async () => {
    const { state, loadFolders } = emptySidebarState();
    const { slice } = await loadSliceWithSet(() => state);

    // messagesProcessed 0 == the engine's opening tick; no refresh is due.
    slice.handleSyncProgress({ foldersTotal: 6, messagesProcessed: 0 } as never);

    expect(loadFolders).toHaveBeenCalled();
    expect(state.mergeNewEmails).not.toHaveBeenCalled();
  });

  // Breaks: a tick fires every ~10 messages, so an ungated adoption runs a
  // folders:list (a withFiledCounts pass over the DB) hundreds of times per
  // sync on the main thread — the exact stall this app profiles for. Once the
  // list is adopted the ONLY thing allowed to re-read it is the throttled count
  // refresh below, so a burst of ticks inside one window costs at most one more.
  it('does not re-list folders on every later tick', async () => {
    // Mirror the real loadFolders: it populates the store's folder list.
    const loadFolders = vi.fn(async () => { state.folders = [{ id: 'f-inbox', path: 'INBOX' }]; });
    const { state } = emptySidebarState({ loadFolders });
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ foldersTotal: 6, messagesProcessed: 0 } as never);
    await settleAdoption();
    for (let processed = 10; processed <= 200; processed += 10) {
      slice.handleSyncProgress({ foldersTotal: 6, messagesProcessed: processed } as never);
      await settleAdoption();
    }

    // 1 adoption + 1 count refresh, for 20 ticks — not 21.
    expect(loadFolders).toHaveBeenCalledTimes(2);
  });

  // Breaks: a slow folders:list has several adoptions in flight at once, each
  // auto-selecting INBOX under the others — a folder the user picked mid-sync
  // gets yanked back, repeatedly.
  it('does not stack a second load while the first is still in flight', async () => {
    // Never resolves: the first adoption stays in flight for the whole test.
    const loadFolders = vi.fn(() => new Promise<void>(() => {}));
    const { state } = emptySidebarState({ loadFolders });
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ foldersTotal: 6, messagesProcessed: 0 } as never);
    slice.handleSyncProgress({ foldersTotal: 6, messagesProcessed: 10 } as never);
    await settleAdoption();

    expect(loadFolders).toHaveBeenCalledTimes(1);
  });

  // Breaks: an account that already has its folders (every sync after the
  // first, and every reconnect) gets its INBOX re-selected out from under the
  // reader. A populated sidebar is the count-refresh's job below, NOT the
  // adoption's — only the adoption auto-selects a folder, so it must stay off.
  it('does not adopt when the sidebar is already populated', async () => {
    const { state } = flatInboxState({ loadFolders: vi.fn().mockResolvedValue(undefined) });
    const { slice } = await loadSliceWithSet(() => state);

    // A tick BELOW the progressive-fill gate: nothing stored yet, so the count
    // refresh is not due either and only the adoption could fire here.
    slice.handleSyncProgress({ foldersTotal: 6, messagesProcessed: 0 } as never);

    expect((state as any).loadFolders).not.toHaveBeenCalled();
  });

  // Breaks: a folders:list that rejects (storage not initialised yet during the
  // main-process restart dev does on every save) leaves the in-flight guard
  // stuck true, and the sidebar never recovers for the life of the renderer.
  it('retries on a later tick after a failed load', async () => {
    const loadFolders = vi.fn()
      .mockRejectedValueOnce(new Error('Storage not initialized'))
      .mockResolvedValue(undefined);
    const { state } = emptySidebarState({ loadFolders });
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ foldersTotal: 6, messagesProcessed: 0 } as never);
    await settleAdoption();
    slice.handleSyncProgress({ foldersTotal: 6, messagesProcessed: 10 } as never);

    expect(loadFolders).toHaveBeenCalledTimes(2);
  });

  // Breaks: a malformed status (an older main process, a null between syncs)
  // throws inside the IPC listener and kills the whole progressive fill with it.
  it('survives a status carrying no folder count', async () => {
    const { state, loadFolders } = emptySidebarState();
    const { slice } = await loadSliceWithSet(() => state);

    expect(() => slice.handleSyncProgress({ messagesProcessed: 10 } as never)).not.toThrow();
    expect(loadFolders).not.toHaveBeenCalled();
  });
});

/**
 * THE REGRESSION: the sidebar badge that never moves during a sync.
 *
 * The badge renders `folders.unread_count`, a STORED column. The engine now
 * re-states it per folder while that folder syncs, but the renderer only SEES a
 * new value by re-listing folders — and it listed once per connect plus once
 * when the whole sync resolved. So the badge sat on its opening number for the
 * entire download while the section totals beside it, which are live queries,
 * climbed by thousands. Reported as "counters are increasing drastically ...
 * just [the] counter is stuck".
 */
describe('handleSyncProgress (folder counts during a sync)', () => {
  beforeEach(() => {
    // The refresh rides the progressive-fill gate, which compares Date.now().
    vi.setSystemTime(new Date('2026-09-09T12:00:00Z'));
  });

  /** Fire-and-forget, so let `await get().loadFolders()` settle and the
   *  in-flight guard clear. Microtasks only — nothing here is on a timer. */
  const settle = () => Promise.resolve().then(() => {}).then(() => {});

  // Breaks: the badge stays frozen for the whole sync. This is the fix.
  it('re-reads the folder list when the fill gate opens', async () => {
    const loadFolders = vi.fn().mockResolvedValue(undefined);
    const { state } = flatInboxState({ loadFolders });
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 50 } as never);

    expect(loadFolders).toHaveBeenCalledTimes(1);
  });

  // Breaks: a folders:list (a withFiledCounts pass over the DB) on every one of
  // the ~2,500 progress ticks a 25k-message sync fires. It must share the list
  // refresh's throttle, not run per batch.
  it('does not re-read on a tick inside the throttle window', async () => {
    const loadFolders = vi.fn().mockResolvedValue(undefined);
    const { state } = flatInboxState({ loadFolders });
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 50 } as never);
    await settle();
    vi.advanceTimersByTime(200); // well inside SYNC_PROGRESS_REFRESH_MS
    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 60 } as never);

    expect(loadFolders).toHaveBeenCalledTimes(1);
  });

  // Breaks: a slow folders:list piles up one call per tick behind the first,
  // each one landing a stale folder array on top of a newer one.
  it('does not stack a second read while one is still in flight', async () => {
    const loadFolders = vi.fn(() => new Promise<void>(() => {})); // never resolves
    const { state } = flatInboxState({ loadFolders });
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 50 } as never);
    vi.advanceTimersByTime(5_000);
    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 100 } as never);
    await settle();

    expect(loadFolders).toHaveBeenCalledTimes(1);
  });

  // Breaks: a rejected folders:list (storage not initialised yet — dev restarts
  // the main process on every save) leaves the guard stuck true and the badge
  // frozen for the life of the renderer, which is the bug this fixes.
  it('recovers on a later tick after a failed read', async () => {
    const loadFolders = vi.fn()
      .mockRejectedValueOnce(new Error('Storage not initialized'))
      .mockResolvedValue(undefined);
    const { state } = flatInboxState({ loadFolders });
    const { slice } = await loadSliceWithSet(() => state);

    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 50 } as never);
    await settle();
    vi.advanceTimersByTime(5_000);
    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 100 } as never);

    expect(loadFolders).toHaveBeenCalledTimes(2);
  });

  // Breaks: the first-run account. An empty sidebar belongs to the ADOPTION
  // (which also selects INBOX); refreshing counts there would race it with a
  // second folders:list that has no selection to make.
  it('leaves an empty sidebar to the adoption', async () => {
    const loadFolders = vi.fn().mockResolvedValue(undefined);
    const state: Record<string, any> = {
      folders: [], selectedFolderId: null, inboxType: 'default', inboxSections: [],
      mergeNewEmails: vi.fn().mockResolvedValue(undefined), loadFolders,
    };
    const { slice } = await loadSliceWithSet(() => state);

    // No folder count on this tick, so the adoption cannot fire either: the
    // count refresh is the only candidate, and it must decline.
    slice.handleSyncProgress({ currentFolder: 'INBOX', messagesProcessed: 50 } as never);

    expect(loadFolders).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// mergeNewEmails — the background refresh must re-read THE PAGE THE USER IS ON.
//
// The field report this guards: Sent showed "1–100 of 1,718" under a page that
// holds far fewer rows. Every sync completion refetched a hardcoded 100 rows at
// offset 0 and unioned them into the in-memory list, so the page grew past its
// own window (the label counts rows in memory) and, on any page but the first,
// silently replaced what the reader was looking at with page 1.
// ---------------------------------------------------------------------------
describe('mergeNewEmails (page-window refresh)', () => {
  const row = (id: string, date: number) => ({ id, threadId: `t-${id}`, date, tags: '', subject: id });

  const mergeHarness = async (state: Record<string, any>, listRows: any[]) => {
    vi.resetModules();
    const list = vi.fn(async () => ({ success: true, data: listRows }));
    (globalThis as any).window = { electronAPI: { emails: { list } } };
    const full: any = { pendingDeletes: [], emailsPage: 0, folders: [], ...state };
    const mod = await import('../../../../../src/store/slices/sync-slice');
    const slice = mod.createSyncSlice(
      ((patch: any) => Object.assign(full, patch)) as any,
      (() => full) as any,
      {} as any,
    );
    return { slice, state: full, list };
  };

  it('asks for the folder page size at the current page offset, not a fixed 100 at 0', async () => {
    // Sent is one of the account's own standard mailboxes: 50 a page. On page 3
    // the refresh must read rows 150-199, which is what the reader can see.
    const { slice, list } = await mergeHarness(
      {
        folders: [{ id: 'f-sent', path: 'Sent', specialUse: '\\Sent' }],
        selectedFolderId: 'f-sent',
        emailsPage: 3,
        emails: [row('e1', 5)],
      },
      [row('e1', 5)],
    );
    await slice.mergeNewEmails('f-sent');
    expect(list).toHaveBeenCalledWith('f-sent', 50, 150);
  });

  it('never leaves more rows in memory than the page holds', async () => {
    // This is the "1–100 of 1,718" label: the Paginator counts the rows in the
    // store, so a merge that grows the array past the window mislabels the page.
    const fresh = Array.from({ length: 50 }, (_, i) => row(`n${i}`, 1000 - i));
    const { slice, state } = await mergeHarness(
      {
        folders: [{ id: 'f-sent', path: 'Sent', specialUse: '\\Sent' }],
        selectedFolderId: 'f-sent',
        emails: [row('old', 1)],
      },
      fresh,
    );
    await slice.mergeNewEmails('f-sent');
    expect(state.emails).toHaveLength(50);
    expect(state.emails[0].id).toBe('n0');
  });

  it('leaves the list untouched when the window came back identical', async () => {
    // A new array identity on every sync tick re-renders every row and rebuilds
    // every thread — the merge must be a no-op when nothing moved.
    const same = [row('e1', 5), row('e2', 4)];
    const { slice, state } = await mergeHarness(
      { folders: [{ id: 'f-work', path: 'Work' }], selectedFolderId: 'f-work', emails: same, emailsTotal: 2, hasMoreEmails: false },
      [row('e1', 5), row('e2', 4)],
    );
    await slice.mergeNewEmails('f-work');
    expect(state.emails).toBe(same);
  });

  it('does not resurrect a row inside the delete-undo window', async () => {
    // It still exists in the DB for 5s, so it is in every refetch; re-adding it
    // makes the deleted mail flash back until the user switches folders.
    const { slice, state } = await mergeHarness(
      {
        folders: [{ id: 'f-work', path: 'Work' }],
        selectedFolderId: 'f-work',
        emails: [row('e1', 5)],
        pendingDeletes: [{ emailId: 'ghost' }],
      },
      [row('e1', 5), row('ghost', 9)],
    );
    await slice.mergeNewEmails('f-work');
    expect(state.emails.map((e: any) => e.id)).toEqual(['e1']);
    expect(state.emailsTotal).toBe(1); // nor is it counted
  });

  it('does not paint an in-flight read of a folder into Trash', async () => {
    const { slice, state, list } = await mergeHarness(
      {
        folders: [{ id: 'f-work', path: 'Work' }, { id: 'f-trash', path: '[Gmail]/Trash' }],
        selectedFolderId: 'f-work',
        emails: [row('inbox-old', 5)],
      },
      [],
    );
    let resolve!: (value: { success: boolean; data: ReturnType<typeof row>[] }) => void;
    list.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));

    const merging = slice.mergeNewEmails('f-work');
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    state.selectedFolderId = 'f-trash';
    state.emails = [row('trash', 7)];
    resolve({ success: true, data: [row('inbox-new', 9)] });
    await merging;

    expect(state.emails.map((email: any) => email.id)).toEqual(['trash']);
  });

  it('swallows an IPC failure rather than breaking the sync-complete handler', async () => {
    vi.resetModules();
    (globalThis as any).window = {
      electronAPI: { emails: { list: vi.fn(async () => { throw new Error('ipc down'); }) } },
    };
    const shown = [row('e1', 5)];
    const full: any = { pendingDeletes: [], emailsPage: 0, folders: [{ id: 'f-work', path: 'Work' }], selectedFolderId: 'f-work', emails: shown };
    const mod = await import('../../../../../src/store/slices/sync-slice');
    const slice = mod.createSyncSlice(((patch: any) => Object.assign(full, patch)) as any, (() => full) as any, {} as any);
    await expect(slice.mergeNewEmails('f-work')).resolves.toBeUndefined();
    expect(full.emails).toBe(shown);
  });
});

describe('flushRealtimeBatch — people you emailed', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  // Breaks: a reader writes to someone new, and under 'trusted' remote images
  // that person's reply keeps its banner until the app restarts — the list of
  // people this account has emailed was read once and never again.
  it("re-reads the active account's correspondents when a Sent copy lands, once per window", async () => {
    const h = await loadFlushHarness({ folders: [{ id: 'f-inbox', path: 'INBOX' }, { id: 'f-sent', path: 'Sent' }] });
    const { refreshEmailedAddresses } = await import('../../../../../src/utils/remote-images');
    vi.mocked(refreshEmailedAddresses).mockClear();

    h.slice.handleRealtimeEvent({ type: 'new', accountId: 'A', emailId: 's1', folderPath: 'Sent' });
    h.slice.handleRealtimeEvent({ type: 'new', accountId: 'A', emailId: 's2', folderPath: 'Sent' });
    await runFlush();
    expect(vi.mocked(refreshEmailedAddresses).mock.calls).toEqual([[]]); // once per window, not per message
  });

  // Breaks (performance): every Inbox arrival re-read the WHOLE list — a scan
  // of the account's sender stats in main and every address over IPC — though
  // an arrival adds nobody the user wrote to.
  it('does not re-read the correspondents for Inbox mail', async () => {
    const h = await loadFlushHarness();
    const { refreshEmailedAddresses } = await import('../../../../../src/utils/remote-images');
    vi.mocked(refreshEmailedAddresses).mockClear();

    h.slice.handleRealtimeEvent({ type: 'new', accountId: 'A', emailId: 'x1', folderPath: 'INBOX' });
    h.slice.handleRealtimeEvent({ type: 'new', accountId: 'B', emailId: 'x2', folderPath: 'INBOX' });
    await runFlush();
    expect(refreshEmailedAddresses).not.toHaveBeenCalled();
  });

  // The active account's Sent folder by its SPECIAL-USE (any name), and a
  // background download of it (foldersUpdated, no per-email event) counts.
  it("knows the active account's special-use Sent folder, arrivals and downloads alike", async () => {
    const h = await loadFlushHarness({ folders: [{ id: 'f-inbox', path: 'INBOX' }, { id: 'f-sent', path: 'Gesendet', specialUse: '\\Sent' }] });
    const { refreshEmailedAddresses } = await import('../../../../../src/utils/remote-images');
    vi.mocked(refreshEmailedAddresses).mockClear();

    h.slice.handleFoldersUpdated('A', 'Gesendet');
    await runFlush();
    expect(refreshEmailedAddresses).toHaveBeenCalledTimes(1);
  });

  // Multi-account: a Sent copy stored in a BACKGROUND account re-reads that
  // account's list (by id), never the active one's — and its Inbox mail none.
  it("re-reads a background account's correspondents when ITS Sent copy lands", async () => {
    const h = await loadFlushHarness();
    const { refreshEmailedAddresses } = await import('../../../../../src/utils/remote-images');
    vi.mocked(refreshEmailedAddresses).mockClear();

    h.slice.handleRealtimeEvent({ type: 'new', accountId: 'B', emailId: 'b1', folderPath: '[Gmail]/Sent Mail' });
    h.slice.handleRealtimeEvent({ type: 'new', accountId: 'C', emailId: 'c1', folderPath: 'INBOX' });
    h.slice.handleRealtimeEvent({ type: 'new', accountId: 'D', emailId: 'd1', folderPath: 'INBOX.Sent' });
    h.slice.handleRealtimeEvent({ type: 'new', accountId: 'E', emailId: 'e1', folderPath: 'Presentations' });
    await runFlush();
    expect(vi.mocked(refreshEmailedAddresses).mock.calls).toEqual([['B'], ['D']]);
  });
});

// ---------------------------------------------------------------------------
// refreshVisibleViewForFolder — what its AI-category line says.
describe('refreshVisibleViewForFolder — the AI category view in the log', () => {
  const loadRefresh = async () => {
    vi.resetModules();
    (globalThis as any).window = { electronAPI: {} };
    return (await import('../../../../../src/store/slices/sync-slice')).refreshVisibleViewForFolder;
  };

  // Breaks: '[Store] refreshView: re-fetching AI category (<slug>)' writes a
  // custom category's slug (made from the name the user typed: "Project
  // Falcon" -> project_falcon) to app.log after every sync of the open folder,
  // or the AI view stops being re-fetched when new mail lands.
  it('logs the category as set, never its slug, and still re-fetches it', async () => {
    const refresh = await loadRefresh();
    const slug = 'sentinel_project_falcon';
    const loadAICategoryEmails = vi.fn(async () => {});
    const state = {
      viewingAICategory: slug, folders: [{ id: 'f1', path: 'INBOX' }], selectedFolderId: 'f1',
      selectedVirtualFolder: null, loadAICategoryEmails,
    };
    // Every level and the raw console, not console.log alone (the renderer
    // logger's INFO method): a slug written at WARN/ERROR/DEBUG counts too.
    // The module was re-imported, so its logger is another instance than
    // these controls'; the capture records its console writes all the same.
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      await refresh(() => state, 'INBOX');
    } finally {
      logs.stop();
    }
    const { lines } = logs;

    expect(loadAICategoryEmails).toHaveBeenCalledWith(slug);
    expect(lines.filter((line) => line.includes('re-fetching AI category'))).toEqual([
      expect.stringMatching(/\[INFO\] \[SyncSlice\] \[Store\] refreshView: re-fetching AI category \(aiCategory=set\) after INBOX sync$/),
    ]);
    for (const line of lines) expect(line.toLowerCase()).not.toContain('sentinel');
  });
});

describe('syncSingleFolder — the folder in the log', () => {
  const PATH = 'Clients/Sentinel Acme';

  // Breaks: '[Store] syncSingleFolder: …<folder path>…' wrote a folder the user
  // named on every line of a sync, and the failure line wrote the server's
  // error text, which can quote the name again. The folder is its label.
  it('names the folder by its label, and a failure by its kind', async () => {
    const { folderLogLabel } = await import('@sarvinbox/core/log-labels');
    const state: Record<string, any> = {
      syncing: false, syncingFolders: new Map(), noteSyncOk: vi.fn(), noteSyncFailure: vi.fn(),
      loadFolders: vi.fn(async () => {}), folders: [], selectedFolderId: null,
    };
    const set = (patch: Record<string, any>) => { Object.assign(state, patch); };
    vi.resetModules();
    (globalThis as any).window = { electronAPI: { imap: { sync: vi.fn(async () => { throw new Error(`SELECT "${PATH}" failed: ${PATH} does not exist`); }) } } };
    (globalThis as any).localStorage = { getItem: () => null, setItem: () => {} };
    const mod = await import('../../../../../src/store/slices/sync-slice');
    const slice: any = mod.createSyncSlice(set as any, () => ({ ...slice, ...state }), {} as any);
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      await slice.syncSingleFolder(PATH);
    } finally {
      logs.stop();
      delete (globalThis as any).localStorage;
    }

    expect(state.noteSyncFailure).toHaveBeenCalled();
    for (const line of logs.lines) expect(line).not.toContain('Sentinel');
    expect(logs.lines.some((line) => line.includes(`syncSingleFolder: Starting sync for ${folderLogLabel(PATH)}`))).toBe(true);
    expect(logs.lines.some((line) => line.includes(`Failed to sync ${folderLogLabel(PATH)}:`) && line.includes("name: 'Error'"))).toBe(true);
  });
});

// app.log is attached to bug reports. A folder's name is text the user typed (a
// client, an illness), and an error's text can quote it or the server's reply.
// What breaks: either is written there again, by every new mail or failed refresh.
describe('what the live refresh writes to the log', () => {
  const PATH = 'Clients/Sentinel Acme';
  const failure = () => { throw Object.assign(new Error(`SELECT "${PATH}" failed`), { code: 'EODD' }); };
  const logged = async (run: () => Promise<unknown>): Promise<string[]> => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try { await run(); } finally { logs.stop(); }
    for (const line of logs.lines) expect(line).not.toContain('Sentinel');
    expect(logs.lines.filter((line) => line.includes('[CONSOLE.ERROR]') || line.includes('[CONSOLE.WARN]'))).toEqual([]);
    return logs.lines;
  };
  const arrival = async (overrides: Record<string, any>) => {
    const h = await loadFlushHarness({ folders: [{ id: 'f-client', path: PATH }], selectedFolderId: 'f-client', ...overrides });
    return logged(async () => {
      h.slice.handleRealtimeEvent({ type: 'new', accountId: 'A', emailId: 'e2', folderPath: PATH });
      await runFlush();
    });
  };
  afterEach(() => vi.restoreAllMocks());

  it('names the refreshed folders by their labels', async () => {
    const { folderLogLabel } = await import('@sarvinbox/core/log-labels');
    const lines = await arrival({});
    expect(lines.some((line) => line.includes('realtime flush:') && line.includes(`folders=[${folderLogLabel(PATH)}]`))).toBe(true);
  });

  it('names a failed refresh by its code', async () => {
    const lines = await arrival({ loadFolders: vi.fn(async () => failure()), refreshUnreadSummary: vi.fn(failure) });
    expect(lines.some((line) => line.includes('realtime flush failed: EODD'))).toBe(true);
  });

  it('names a page that could not be read by its code', async () => {
    const h = await loadFlushHarness({ folders: [{ id: 'f-client', path: PATH }], selectedFolderId: 'f-client', emails: [], emailsPage: 0, pendingDeletes: [] });
    (globalThis as any).window.electronAPI = new Proxy({}, { get: () => new Proxy({}, { get: () => failure }) });
    const lines = await logged(() => h.slice.mergeNewEmails('f-client'));
    expect(lines.some((line) => line.includes('a page of the list could not be read') && line.includes('EODD'))).toBe(true);
  });

  it('names a folder list that could not be read mid-sync by its code', async () => {
    const status = { state: 'syncing', currentFolder: PATH, foldersCompleted: 0, foldersTotal: 3, messagesProcessed: 500, messagesTotal: 900, percentComplete: 55, startTime: 1 };
    const empty = await loadFlushHarness({ folders: [], loadFolders: vi.fn(async () => failure()) });
    const adopting = await logged(async () => { empty.slice.handleSyncProgress(status); await vi.advanceTimersByTimeAsync(10); });
    expect(adopting.some((line) => line.includes('mid-sync folder adoption failed: EODD'))).toBe(true);
    const listed = await loadFlushHarness({ loadFolders: vi.fn(async () => failure()) });
    const refreshing = await logged(async () => { listed.slice.handleSyncProgress(status); await vi.advanceTimersByTimeAsync(10); });
    expect(refreshing.some((line) => line.includes('mid-sync folder count refresh failed: EODD'))).toBe(true);
  });
});
