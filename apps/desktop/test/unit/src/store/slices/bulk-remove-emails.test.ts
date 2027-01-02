import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { toldInNotices } from '../../../../helpers/action-notices';

const confirm = vi.hoisted(() => vi.fn());
vi.mock('../../../../../src/store/confirm-service', () => ({ requestConfirm: confirm }));

type BulkResponse = {
  success: boolean;
  error?: string;
  data?: { processedIds: string[]; failedIds: string[]; queuedIds?: string[] };
};

type BulkProgress = { requestId: string; action: string; accountId?: string; emailIds: string[] };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const row = (id: string, accountId = 'account-a', extra: Record<string, any> = {}) => ({
  id, accountId, threadId: `thread-${id}`, date: 1_000, tags: '|INBOX|', ...extra,
});
const ids = (rows: any[]) => rows.map((email) => email.id);

async function loadSlice(seed: Record<string, any> = {}) {
  vi.resetModules();
  const bulkAction = vi.fn(async (): Promise<BulkResponse> => ({ success: true }));
  (globalThis as any).window = { electronAPI: { emails: { bulkAction } } };
  const { createEmailActionsSlice } = await import('../../../../../src/store/slices/email-actions-slice');
  const { createStore } = await import('zustand/vanilla');
  const store = createStore<any>((set, get, api) => ({
    ...createEmailActionsSlice(set, get, api),
    emails: [], threadEmails: [], searchResults: [], sectionData: {}, sectionLoading: new Set(),
    inboxType: 'default', inboxSections: [],
    folders: [{ id: 'inbox', path: 'INBOX' }],
    activeAccountId: 'account-a', viewAccountId: null, threadAccountId: null,
    selectedFolderId: null, selectedVirtualFolder: 'virtual-unified',
    viewingAICategory: null, viewingSection: null, viewingSnoozed: false,
    selectedEmailId: null, highlightedEmailId: null,
    searchQuery: '', searchPage: 0, searching: false, loadingMoreEmails: false,
    activeInboxFilter: null, emailsPage: 0, emailsTotal: 25,
    loadFolders: vi.fn(async () => {}), refreshCategoryCounts: vi.fn(async () => {}),
    refreshUnreadSummary: vi.fn(async () => {}), goToEmailPage: vi.fn(async () => {}),
    goToSearchPage: vi.fn(async () => {}), loadSectionEmails: vi.fn(async () => {}),
    ...seed,
  }));
  return { actions: store.getState(), get: store.getState, set: store.setState, bulkAction, told: await toldInNotices() };
}

// Use the real pager and action slices against a small paged backend. A spy on
// goToEmailPage alone misses its loading guard, the cause of the refill race.
async function loadPagedSlices(view: Record<string, any> = {}, { withProgress = false } = {}) {
  vi.resetModules();
  const [{ createStore }, { createEmailsSlice }, { createEmailActionsSlice }, { getPageSizeForState }] = await Promise.all([
    import('zustand/vanilla'),
    import('../../../../../src/store/slices/emails-slice'),
    import('../../../../../src/store/slices/email-actions-slice'),
    import('../../../../../src/store/helpers'),
  ]);
  const base = {
    activeAccountId: 'account-a', accounts: [{ id: 'account-a' }],
    selectedFolderId: 'inbox', selectedVirtualFolder: null, viewingAICategory: null,
    viewingSection: null, viewingSectionPageSize: 50, viewingSnoozed: false,
    searchQuery: '', searchResults: [], searchPage: 0, searching: false,
    activeInboxFilter: null, inboxType: 'default', inboxSections: [],
    folders: [{ id: 'inbox', path: 'INBOX' }, { id: 'sent', path: 'Sent', specialUse: '\\Sent' }],
    ...view,
  };
  const pageSize = getPageSizeForState(base);
  const original = Array.from({ length: pageSize * 2 + 3 }, (_, index) => row(`e${index}`));
  let backend = [...original];
  const removeLocally = (removed: string[]) => { backend = backend.filter((email) => !removed.includes(email.id)); };
  const restoreLocally = (restored: string[]) => {
    const retainedIds = new Set([...ids(backend), ...restored]);
    backend = original.filter((email) => retainedIds.has(email.id));
  };
  const pageFetch = vi.fn(async (limit: number, offset: number) => ({ success: true, data: backend.slice(offset, offset + limit) }));
  const bulkAction = vi.fn(async (removed: string[], ..._request: unknown[]): Promise<BulkResponse> => {
    removeLocally(removed);
    return { success: true, data: { processedIds: removed, failedIds: [] } };
  });
  const progressListeners = new Set<(progress: BulkProgress) => void>();
  const onBulkActionProgress = vi.fn((callback: (progress: BulkProgress) => void) => {
    progressListeners.add(callback);
    return vi.fn(() => { progressListeners.delete(callback); });
  });
  const emitProgress = (progress: BulkProgress) => { for (const listener of progressListeners) listener(progress); };
  const categoryCounts = async () => ({ success: true, data: { [base.viewingAICategory || 'promotions']: backend.length } });
  (globalThis as any).window = {
    electronAPI: {
      emails: {
        bulkAction,
        ...(withProgress ? { onBulkActionProgress } : {}),
        // A folder's page comes with the number of conversations in it.
        list: async (_folder: string, limit: number, offset = 0) => ({ ...(await pageFetch(limit, offset)), total: backend.length }),
        getAll: pageFetch, getImportant: pageFetch, getStarred: pageFetch,
        getVirtualFolderCounts: async () => ({ success: true, data: { all: backend.length, important: backend.length, starred: backend.length, snoozed: backend.length } }),
        listBySection: (_filter: string, limit: number, offset: number) => pageFetch(limit, offset),
        sectionCounts: async (filters: string[]) => ({ success: true, data: Object.fromEntries(filters.map((filter) => [filter, backend.length])) }),
      },
      ai: {
        getByCategory: (_category: string, limit: number, offset: number) => pageFetch(limit, offset),
        getCategoryCounts: categoryCounts,
      },
      accounts: {
        unifiedCategoryCounts: categoryCounts,
        unifiedInbox: async ({ limit, offset }: { limit: number; offset: number }) => {
          const result = await pageFetch(limit, offset);
          return { success: true, data: { emails: result.data, total: backend.length, hasMore: offset + result.data.length < backend.length } };
        },
        unifiedSection: ({ limit, offset }: { limit: number; offset: number }) => pageFetch(limit, offset),
        unifiedSectionCounts: async ({ filters }: { filters: string[] }) => ({ success: true, data: Object.fromEntries(filters.map((filter) => [filter, backend.length])) }),
      },
      snooze: { listEmails: async ({ limit, offset }: { limit: number; offset: number }) => ({ ...await pageFetch(limit, offset), total: backend.length }) },
    },
  };
  const store = createStore<any>((set, get, api) => ({
    ...createEmailsSlice(set, get, api),
    ...createEmailActionsSlice(set, get, api),
    ...base,
    loadFolders: vi.fn(async () => set((state: any) => ({ folders: state.folders.map((folder: any) => ({ ...folder, totalCount: backend.length, serverMessageCount: 0 })) }))),
    refreshCategoryCounts: vi.fn(async () => {}), refreshUnreadSummary: vi.fn(async () => {}),
  }));
  await store.getState().loadFolders();
  await store.getState().goToEmailPage(0);
  store.getState().loadFolders.mockClear();
  return { get: store.getState, set: store.setState, original, pageSize, pageFetch, bulkAction, removeLocally, restoreLocally, emitProgress, onBulkActionProgress, progressListeners };
}

beforeEach(() => {
  confirm.mockReset().mockResolvedValue(true);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  delete (globalThis as any).window;
  vi.restoreAllMocks();
});

describe('bulkRemoveEmails account routing and acknowledgements', () => {
  it('captures all 25 owning accounts before confirmation can refresh the page', async () => {
    const original = Array.from({ length: 25 }, (_, index) => row(`e${index}`, index < 10 ? 'account-a' : 'account-b'));
    const confirmation = deferred<boolean>();
    confirm.mockReturnValueOnce(confirmation.promise);
    const { actions, get, set, bulkAction, told } = await loadSlice({ emails: original });
    const removing = actions.bulkRemoveEmails(ids(original), 'delete');

    expect(bulkAction).not.toHaveBeenCalled();
    set({ emails: [row('new-arrival', 'account-b')] });
    confirmation.resolve(true);
    await removing;

    expect(bulkAction).toHaveBeenCalledWith(ids(original.slice(0, 10)), 'delete', 'account-a', false);
    expect(bulkAction).toHaveBeenCalledWith(ids(original.slice(10)), 'delete', 'account-b', false);
    expect(ids(get().emails)).toEqual(['new-arrival']);
    expect(told).not.toHaveBeenCalled();
  }, heavyTestTimeout(850));

  it('does nothing when a bulk confirmation is cancelled', async () => {
    confirm.mockResolvedValueOnce(false);
    const original = Array.from({ length: 20 }, (_, index) => row(`e${index}`));
    const { actions, get, bulkAction } = await loadSlice({ emails: original });
    await actions.bulkRemoveEmails(ids(original), 'delete');
    expect(get().emails).toBe(original);
    expect(bulkAction).not.toHaveBeenCalled();
  });

  it('explains that 25 unified messages move to each of their two accounts’ Trash', async () => {
    const original = Array.from({ length: 25 }, (_, index) => row(`e${index}`, index < 10 ? 'account-a' : 'account-b'));
    const { actions, told } = await loadSlice({ emails: original });
    await actions.bulkRemoveEmails(ids(original), 'delete');
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0][0].message).toBe("You're about to move 25 messages to Trash across 2 accounts. Find these messages in each account's Trash. Continue?");
    expect(told).not.toHaveBeenCalled();
  });

  it('captures the active account for single-account rows before an account switch', async () => {
    const confirmation = deferred<boolean>();
    confirm.mockReturnValueOnce(confirmation.promise);
    const original = Array.from({ length: 20 }, (_, index) => row(`e${index}`, 'account-a', { accountId: undefined }));
    const { actions, get, set, bulkAction } = await loadSlice({ emails: original, selectedVirtualFolder: null, selectedFolderId: 'inbox' });
    const removing = actions.bulkRemoveEmails(ids(original), 'delete');
    const newView = [row('other-account', 'account-b')];
    set({ activeAccountId: 'account-b', emails: newView });
    confirmation.resolve(true);
    await removing;
    expect(bulkAction).toHaveBeenCalledWith(ids(original), 'delete', 'account-a', false);
    expect(get().emails).toBe(newView);
  });

  it('awaits the account requests and accepts queued messages', async () => {
    const pending = deferred<BulkResponse>();
    const { actions, get, bulkAction, told } = await loadSlice({ emails: [row('e1'), row('e2')] });
    bulkAction.mockReturnValueOnce(pending.promise);
    let complete = false;
    const removing = actions.bulkRemoveEmails(['e1', 'e2'], 'delete').then(() => { complete = true; });
    await Promise.resolve();
    expect(complete).toBe(false);
    expect(get().loadFolders).not.toHaveBeenCalled();

    pending.resolve({ success: true, data: { processedIds: ['e1'], failedIds: [], queuedIds: ['e2'] } });
    await removing;
    expect(ids(get().emails)).toEqual([]);
    expect(complete).toBe(true);
    expect(told).not.toHaveBeenCalled();
    expect(get().goToEmailPage).toHaveBeenCalledWith(0);
  });

  it('restores only failed and omitted rows without overwriting a background refresh', async () => {
    const pending = deferred<BulkResponse>();
    const failed = row('failed');
    const omitted = row('omitted');
    const original = [row('accepted'), failed, omitted, row('keep')];
    const { actions, get, set, bulkAction, told } = await loadSlice({ emails: original, searchResults: original });
    bulkAction.mockReturnValueOnce(pending.promise);
    const removing = actions.bulkRemoveEmails(['accepted', 'failed', 'omitted'], 'delete');
    const freshKeep = row('keep', 'account-a', { tags: '|INBOX|read|' });
    set({ emails: [row('new-arrival'), freshKeep], searchResults: [freshKeep] });
    pending.resolve({ success: false, data: { processedIds: ['accepted'], failedIds: ['failed'] } });
    await removing;

    expect(ids(get().emails)).toEqual(['new-arrival', 'failed', 'omitted', 'keep']);
    expect(get().emails.find((email: any) => email.id === 'keep')).toBe(freshKeep);
    expect(ids(get().searchResults)).toEqual(['failed', 'omitted', 'keep']);
    expect(told).toHaveBeenCalledWith('Could not delete 2 messages. Try again.');
  });

  // Breaks: "1-25 of 60" after 24 conversations are gone, or a refused one is
  // back in the list and missing from the number.
  it('counts the conversations that went, and those that came back', async () => {
    const pending = deferred<BulkResponse>();
    const emails = [row('gone'), row('gone-2', 'account-a', { threadId: 'thread-gone' }), row('failed'), row('keep')];
    const { actions, get, bulkAction } = await loadSlice({ emails, searchResults: emails, emailsTotal: 60, searchTotal: 40 });
    bulkAction.mockReturnValueOnce(pending.promise);
    const removing = actions.bulkRemoveEmails(['gone', 'gone-2', 'failed'], 'archive');
    expect([get().emailsTotal, get().searchTotal]).toEqual([58, 38]);
    pending.resolve({ success: false, data: { processedIds: ['gone', 'gone-2'], failedIds: ['failed'] } });
    await removing;
    expect(ids(get().searchResults)).toEqual(['failed', 'keep']);
    // The list itself is read again by now, its number with it.
    expect(get().searchTotal).toBe(39);
    expect(get().goToEmailPage).toHaveBeenCalled();
  });

  // The connection is named only while there is none (LT-060).
  it('keeps successful account groups removed when another request rejects', async () => {
    const { actions, get, bulkAction, told } = await loadSlice({ emails: [row('e1'), row('e2', 'account-b')], connectionStatus: 'disconnected' });
    bulkAction.mockResolvedValueOnce({ success: true }).mockRejectedValueOnce(new Error('connection unavailable'));
    await actions.bulkRemoveEmails(['e1', 'e2'], 'delete');
    expect(ids(get().emails)).toEqual(['e2']);
    expect(told).toHaveBeenCalledWith('Could not delete 1 message. Check your connection and try again.');
  });

  it('removes accepted rows reintroduced by a refresh while keeping fresh failed rows', async () => {
    const pending = deferred<BulkResponse>();
    const { actions, get, set, bulkAction } = await loadSlice({ emails: [row('accepted'), row('failed')] });
    bulkAction.mockReturnValueOnce(pending.promise);
    const removing = actions.bulkRemoveEmails(['accepted', 'failed'], 'delete');
    const freshFailed = row('failed', 'account-a', { tags: '|INBOX|read|' });
    set({ emails: [row('new-arrival'), row('accepted'), freshFailed] });
    pending.resolve({ success: false, data: { processedIds: ['accepted'], failedIds: ['failed'] } });
    await removing;
    expect(ids(get().emails)).toEqual(['new-arrival', 'failed']);
    expect(get().emails[1]).toBe(freshFailed);
  });

  it('treats a legacy success:false response as a complete failure', async () => {
    const { actions, get, bulkAction, told } = await loadSlice({ emails: [row('e1'), row('e2')] });
    bulkAction.mockResolvedValueOnce({ success: false, error: 'Account unavailable' });
    await actions.bulkRemoveEmails(['e1', 'e2'], 'delete');
    expect(ids(get().emails)).toEqual(['e1', 'e2']);
    expect(told).toHaveBeenCalledOnce();
    expect(get().goToEmailPage).not.toHaveBeenCalled();
  });

  it('gives explicit failures priority over processed or queued acknowledgements', async () => {
    const { actions, get, bulkAction } = await loadSlice({ emails: [row('e1'), row('e2')] });
    bulkAction.mockResolvedValueOnce({ success: true, data: { processedIds: ['e1', 'e2'], failedIds: ['e2'], queuedIds: ['e2'] } });
    await actions.bulkRemoveEmails(['e1', 'e2'], 'delete');
    expect(ids(get().emails)).toEqual(['e2']);
  });

  it('preserves fresh selected row flags received while confirmation is open', async () => {
    const confirmation = deferred<boolean>();
    confirm.mockReturnValueOnce(confirmation.promise);
    const original = Array.from({ length: 20 }, (_, index) => row(`e${index}`));
    const { actions, get, set, bulkAction } = await loadSlice({ emails: original });
    bulkAction.mockResolvedValueOnce({ success: false });
    const removing = actions.bulkRemoveEmails(ids(original), 'delete');
    const fresh = row('e0', 'account-a', { tags: '|INBOX|read|' });
    set({ emails: [fresh, ...original.slice(1)] });
    confirmation.resolve(true);
    await removing;
    expect(get().emails[0]).toBe(fresh);
  });
});

describe('bulkRemoveEmails rollback respects navigation and sections', () => {
  it('does not remove the new view if navigation occurs during confirmation', async () => {
    const confirmation = deferred<boolean>();
    confirm.mockReturnValueOnce(confirmation.promise);
    const original = Array.from({ length: 20 }, (_, index) => row(`e${index}`, 'account-b'));
    const { actions, get, set, bulkAction } = await loadSlice({ emails: original });
    const removing = actions.bulkRemoveEmails(ids(original), 'delete');
    const newView = [row('e0', 'account-b'), row('other-message')];
    set({ selectedVirtualFolder: null, selectedFolderId: 'different-folder', emails: newView });
    confirmation.resolve(true);
    await removing;
    expect(bulkAction).toHaveBeenCalledWith(ids(original), 'delete', 'account-b', false);
    expect(get().emails).toBe(newView);
    expect(get().goToEmailPage).not.toHaveBeenCalled();
  });

  it('does not inject a failed selection into a different page or conversation', async () => {
    const pending = deferred<BulkResponse>();
    const { actions, get, set, bulkAction } = await loadSlice({ emails: [row('e1')], threadEmails: [row('e1')], selectedEmailId: 'e1' });
    bulkAction.mockReturnValueOnce(pending.promise);
    const removing = actions.bulkRemoveEmails(['e1'], 'delete');
    const newPage = [row('new-page')];
    const newThread = [row('other-thread')];
    set({ emailsPage: 1, emails: newPage, threadEmails: newThread, selectedEmailId: 'other-thread' });
    pending.resolve({ success: false });
    await removing;
    expect(get().emails).toBe(newPage);
    expect(get().threadEmails).toBe(newThread);
    expect(get().selectedEmailId).toBe('other-thread');
    expect(get().goToEmailPage).not.toHaveBeenCalled();
  });

  it('restores a failed section row without replacing updated counts or other rows', async () => {
    const pending = deferred<BulkResponse>();
    const original = [row('e1'), row('keep')];
    const section = { emails: original, threads: [], offset: 2, hasMore: true, total: 12, loading: false, page: 0 };
    const { actions, get, set, bulkAction } = await loadSlice({ emails: [], sectionData: { primary: section } });
    bulkAction.mockReturnValueOnce(pending.promise);
    const removing = actions.bulkRemoveEmails(['e1'], 'delete');
    expect(bulkAction).toHaveBeenCalledWith(['e1'], 'delete', 'account-a', false);
    const freshKeep = row('keep', 'account-a', { tags: '|INBOX|starred|' });
    set({ sectionData: { primary: { ...section, emails: [row('new-arrival'), freshKeep], total: 14 } } });
    pending.resolve({ success: false });
    await removing;
    expect(ids(get().sectionData.primary.emails)).toEqual(['new-arrival', 'e1', 'keep']);
    expect(get().sectionData.primary.emails.find((email: any) => email.id === 'keep')).toBe(freshKeep);
    expect(get().sectionData.primary.total).toBe(14);
  });

  it('undoes its section count decrement when the section has not refreshed', async () => {
    const original = [row('e1'), row('keep')];
    const section = { emails: original, threads: [], offset: 2, hasMore: false, total: 2, loading: false };
    const { actions, get, bulkAction } = await loadSlice({ emails: [], sectionData: { primary: section } });
    bulkAction.mockResolvedValueOnce({ success: false });
    await actions.bulkRemoveEmails(['e1'], 'delete');
    expect(ids(get().sectionData.primary.emails)).toEqual(['e1', 'keep']);
    expect(get().sectionData.primary.total).toBe(2);
  });

  it('refills and clamps the original Promotions page after all selected rows are accepted', async () => {
    const { actions, get, set } = await loadSlice({ emails: [row('e1')], viewingAICategory: 'promotions', emailsPage: 1 });
    get().goToEmailPage.mockImplementation(async (page: number) => {
      if (page === 0) set({ emails: [row('next-promotion')], emailsPage: 0 });
    });
    await actions.bulkRemoveEmails(['e1'], 'delete');
    expect(get().goToEmailPage).toHaveBeenNthCalledWith(1, 1);
    expect(get().goToEmailPage).toHaveBeenNthCalledWith(2, 0);
    expect(get().viewingAICategory).toBe('promotions');
    expect(ids(get().emails)).toEqual(['next-promotion']);
  });
});

describe('bulkRemoveEmails page refill through the real pager', () => {
  const categoryViews = ['important', 'needs_response', 'reminders', 'meetings', 'invoices', 'finance', 'promotions', 'social']
    .map((category) => ({ label: category, view: { viewingAICategory: category } }));
  const otherViews: Array<{ label: string; view: Record<string, any>; order?: boolean[] }> = [
    { label: 'unified category', view: { viewingAICategory: 'promotions', selectedFolderId: null, selectedVirtualFolder: 'virtual-unified' } },
    { label: 'All Inboxes', view: { selectedFolderId: null, selectedVirtualFolder: 'virtual-unified' } },
    { label: 'All Email', view: { selectedFolderId: null, selectedVirtualFolder: 'virtual-all' } },
    { label: 'Inbox', view: {} },
    { label: 'Sent', view: { selectedFolderId: 'sent' } },
    // This view also says in which order its pages are cut: newest first here, priority order is off.
    { label: 'Important virtual folder', view: { selectedFolderId: null, selectedVirtualFolder: 'virtual-important' }, order: [false] },
    { label: 'Starred', view: { selectedFolderId: null, selectedVirtualFolder: 'virtual-starred' } },
    { label: 'Snoozed', view: { selectedFolderId: null, viewingSnoozed: true } },
    { label: 'full section', view: { viewingSection: 'important' } },
  ];

  it.each([...categoryViews, ...otherViews])('loads the next page window after deleting every visible row in $label', async ({ view, order = [] }: (typeof otherViews)[number]) => {
    const { get, original, pageSize, pageFetch } = await loadPagedSlices(view);
    expect(ids(get().emails)).toEqual(ids(original.slice(0, pageSize)));

    await get().bulkRemoveEmails(ids(get().emails), 'delete');

    expect(ids(get().emails)).toEqual(ids(original.slice(pageSize, pageSize * 2)));
    expect(get().emailsPage).toBe(0);
    expect(get().emailsTotal).toBe(pageSize + 3);
    expect(get().hasMoreEmails).toBe(true);
    expect(pageFetch).toHaveBeenLastCalledWith(pageSize, 0, ...order);
  });

  it('waits for a pre-delete page request to finish before refilling', async () => {
    const { get, original, pageSize, pageFetch } = await loadPagedSlices({ viewingAICategory: 'promotions' });
    const stalePage = deferred<{ success: boolean; data: any[] }>();
    pageFetch.mockReturnValueOnce(stalePage.promise);
    const refreshing = get().goToEmailPage(0);
    expect(get().loadingMoreEmails).toBe(true);
    let finished = false;
    const removing = get().bulkRemoveEmails(ids(original.slice(0, pageSize)), 'delete').then(() => { finished = true; });
    await vi.waitFor(() => expect(get().loadFolders).toHaveBeenCalled());

    expect(finished).toBe(false);
    expect(pageFetch).toHaveBeenCalledTimes(2);
    stalePage.resolve({ success: true, data: original.slice(0, pageSize) });
    await Promise.all([refreshing, removing]);

    expect(ids(get().emails)).toEqual(ids(original.slice(pageSize, pageSize * 2)));
    expect(pageFetch).toHaveBeenCalledTimes(3);
    expect(get().loadingMoreEmails).toBe(false);
  });

  it.each([
    { label: 'category', view: { viewingAICategory: 'promotions' } },
    ...otherViews,
  ])('preserves a new tab when leaving $label while awaiting a page request', async ({ view }) => {
    const { get, set, original, pageSize, pageFetch } = await loadPagedSlices(view);
    const stalePage = deferred<{ success: boolean; data: any[] }>();
    pageFetch.mockReturnValueOnce(stalePage.promise);
    const refreshing = get().goToEmailPage(0);
    const removing = get().bulkRemoveEmails(ids(original.slice(0, pageSize)), 'delete');
    await vi.waitFor(() => expect(get().loadFolders).toHaveBeenCalled());

    const socialRows = [row('social-arrival')];
    set({ viewingAICategory: 'social', selectedVirtualFolder: null, viewingSection: null, viewingSnoozed: false, emails: socialRows, emailsTotal: 1 });
    await removing;
    stalePage.resolve({ success: true, data: original.slice(0, pageSize) });
    await refreshing;

    expect(get().viewingAICategory).toBe('social');
    expect(get().emails).toBe(socialRows);
    expect(pageFetch).toHaveBeenCalledTimes(2);
  });

  it('still refills when a badge-count refresh fails', async () => {
    const { get, original, pageSize } = await loadPagedSlices({ viewingAICategory: 'finance' });
    get().refreshCategoryCounts.mockRejectedValueOnce(new Error('count unavailable'));
    await get().bulkRemoveEmails(ids(get().emails), 'delete');
    expect(ids(get().emails)).toEqual(ids(original.slice(pageSize, pageSize * 2)));
  });

  it('refills an accepted mailbox deletion while unread-summary refresh remains pending', async () => {
    const { get, original, pageSize } = await loadPagedSlices();
    const summary = deferred<void>();
    get().refreshUnreadSummary.mockReturnValueOnce(summary.promise);
    let finished = false;
    const removing = get().bulkRemoveEmails(ids(get().emails), 'delete').then(() => { finished = true; });
    try {
      await vi.waitFor(() => {
        expect(ids(get().emails)).toEqual(ids(original.slice(pageSize, pageSize * 2)));
        expect(finished).toBe(true);
      });
      expect(get().refreshUnreadSummary).toHaveBeenCalledOnce();
    } finally {
      summary.resolve();
      await removing;
    }
  });

  it('refills a category despite orphan search-loading flags when no search is active', async () => {
    const { get, set, original, pageSize } = await loadPagedSlices({ viewingAICategory: 'promotions' });
    set({ searching: true, searchingServer: true });
    const removing = get().bulkRemoveEmails(ids(get().emails), 'delete');
    try {
      await vi.waitFor(() => expect(ids(get().emails)).toEqual(ids(original.slice(pageSize, pageSize * 2))));
      expect(get().searchQuery).toBe('');
    } finally {
      set({ searching: false, searchingServer: false });
      await removing;
    }
  });
});

describe('bulkRemoveEmails local progress before the server response', () => {
  it.each([
    { label: 'category', view: { viewingAICategory: 'promotions' } },
    { label: 'Inbox', view: {} },
    { label: 'All Inboxes', view: { selectedFolderId: null, selectedVirtualFolder: 'virtual-unified' } },
  ])('refills $label from local progress while the final response is still pending', async ({ view }) => {
    const { get, original, pageSize, pageFetch, bulkAction, removeLocally, emitProgress, onBulkActionProgress, progressListeners } = await loadPagedSlices(view, { withProgress: true });
    const response = deferred<BulkResponse>();
    const removed = ids(original.slice(0, pageSize));
    bulkAction.mockImplementationOnce(async (selected) => { removeLocally(selected); return response.promise; });
    let finished = false;
    const removing = get().bulkRemoveEmails(removed, 'delete').then(() => { finished = true; });
    await vi.waitFor(() => expect(bulkAction).toHaveBeenCalledOnce());
    const requestId = bulkAction.mock.calls[0][4] as string;
    expect(requestId).toEqual(expect.any(String));
    expect(requestId.length).toBeGreaterThan(0);
    expect(onBulkActionProgress).toHaveBeenCalledOnce();

    emitProgress({ requestId: `other-${requestId}`, action: 'delete', accountId: 'account-a', emailIds: removed });
    emitProgress({ requestId, action: 'delete', accountId: 'account-a', emailIds: ['unselected-message'] });
    await Promise.resolve();
    await Promise.resolve();
    expect(pageFetch).toHaveBeenCalledTimes(1);
    emitProgress({ requestId, action: 'delete', accountId: 'account-a', emailIds: removed });
    await vi.waitFor(() => expect(ids(get().emails)).toEqual(ids(original.slice(pageSize, pageSize * 2))));
    expect(finished).toBe(false);
    expect(progressListeners.size).toBe(1);

    response.resolve({ success: true, data: { processedIds: removed, failedIds: [] } });
    await removing;
    expect(ids(get().emails)).toEqual(ids(original.slice(pageSize, pageSize * 2)));
    expect(get().emailsTotal).toBe(pageSize + 3);
    expect(progressListeners.size).toBe(0);
    expect(onBulkActionProgress.mock.results[0].value).toHaveBeenCalledOnce();
  });

  // Breaks: in a list of all folders, archiving or moving many mails takes them off the
  // screen although they belong there; or the rows name their old folder, and the next
  // action goes there, until a slow mail server has answered.
  it.each([
    ['archived', 'archive'],
    ['moved to another folder', 'move'],
  ])('reads Starred again as soon as mail in it is %s, and takes nothing off it', async (_what, action) => {
    const h = await loadPagedSlices({ selectedFolderId: null, selectedVirtualFolder: 'virtual-starred' }, { withProgress: true });
    const chosen = ids(h.original.slice(0, 3));
    const response = deferred<BulkResponse>();
    const ask = vi.fn(async (..._request: unknown[]) => response.promise);
    if (action === 'archive') h.bulkAction.mockImplementationOnce(ask);
    else Object.assign((window as any).electronAPI.emails, { bulkMoveToFolder: ask });
    const page = ids(h.original.slice(0, h.pageSize));
    h.pageFetch.mockClear();

    const done = action === 'archive' ? h.get().bulkRemoveEmails(chosen, 'archive') : h.get().bulkMoveToFolder(chosen, 'sent');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce());
    expect(ids(h.get().emails)).toEqual(page);
    expect(h.pageFetch).not.toHaveBeenCalled();

    // Main has filed them; the mail server has not answered yet.
    h.original.slice(0, 3).forEach((email) => { email.tags = '|Archive|starred|'; });
    h.emitProgress({ requestId: ask.mock.calls[0].at(-1) as string, action, accountId: 'account-a', emailIds: chosen });
    await vi.waitFor(() => expect(h.pageFetch).toHaveBeenCalledOnce());
    expect(h.get().loadFolders).toHaveBeenCalled();
    expect(ids(h.get().emails)).toEqual(page);

    response.resolve({ success: true, data: { processedIds: chosen, failedIds: [] } });
    expect(await done).toBe(true);
    expect(h.pageFetch).toHaveBeenCalledTimes(2);
    expect(ids(h.get().emails)).toEqual(page);
    expect(h.get().emails[0].tags).toBe('|Archive|starred|');
    expect(h.progressListeners.size).toBe(0);
  });

  // Breaks: the list cannot be read while the mail server works, and the user hears nothing of what the server said.
  it('goes on when the early read of Starred fails, and tells of what was refused', async () => {
    const h = await loadPagedSlices({ selectedFolderId: null, selectedVirtualFolder: 'virtual-starred' }, { withProgress: true });
    const told = await toldInNotices();
    const chosen = ids(h.original.slice(0, 3));
    const response = deferred<BulkResponse>();
    h.bulkAction.mockImplementationOnce(async () => response.promise);
    const done = h.get().bulkRemoveEmails(chosen, 'archive');
    await vi.waitFor(() => expect(h.bulkAction).toHaveBeenCalledOnce());
    const refresh = h.get().refreshInboxView;
    const failing = vi.fn(async () => { throw new Error('database is locked'); });
    h.set({ refreshInboxView: failing });
    h.emitProgress({ requestId: h.bulkAction.mock.calls[0][4] as string, action: 'archive', accountId: 'account-a', emailIds: chosen });
    await vi.waitFor(() => expect(failing).toHaveBeenCalledOnce());
    h.set({ refreshInboxView: refresh });
    response.resolve({ success: false, data: { processedIds: chosen.slice(1), failedIds: ['e0'] } });
    expect(await done).toBe(true);
    expect(told).toHaveBeenCalledWith(expect.stringMatching(/^Could not archive 1 message\./));
    expect(ids(h.get().emails)).toEqual(ids(h.original.slice(0, h.pageSize)));
  });

  it('preserves navigation while a progress-triggered refill waits for an older read', async () => {
    const { get, set, original, pageSize, pageFetch, bulkAction, removeLocally, emitProgress, progressListeners } = await loadPagedSlices({ viewingAICategory: 'promotions' }, { withProgress: true });
    const staleRead = deferred<{ success: boolean; data: any[] }>();
    pageFetch.mockReturnValueOnce(staleRead.promise);
    const refreshing = get().goToEmailPage(0);
    const response = deferred<BulkResponse>();
    const removed = ids(original.slice(0, pageSize));
    bulkAction.mockImplementationOnce(async (selected) => { removeLocally(selected); return response.promise; });
    const removing = get().bulkRemoveEmails(removed, 'delete');
    await vi.waitFor(() => expect(bulkAction).toHaveBeenCalledOnce());
    const requestId = bulkAction.mock.calls[0][4] as string;
    emitProgress({ requestId, action: 'delete', accountId: 'account-a', emailIds: removed });
    await Promise.resolve();
    const socialRows = [row('social-result')];
    set({ viewingAICategory: 'social', emails: socialRows });
    response.resolve({ success: true, data: { processedIds: removed, failedIds: [] } });
    await removing;
    staleRead.resolve({ success: true, data: original.slice(0, pageSize) });
    await refreshing;

    expect(get().emails).toBe(socialRows);
    expect(get().viewingAICategory).toBe('social');
    expect(pageFetch).toHaveBeenCalledTimes(2);
    expect(progressListeners.size).toBe(0);
  });

  it('restores a failed row and keeps one page after the backend rolls back local progress', async () => {
    const { get, original, pageSize, bulkAction, removeLocally, restoreLocally, emitProgress, onBulkActionProgress } = await loadPagedSlices({ viewingAICategory: 'promotions' }, { withProgress: true });
    const told = await toldInNotices();
    const response = deferred<BulkResponse>();
    const removed = ids(original.slice(0, pageSize));
    bulkAction.mockImplementationOnce(async (selected) => { removeLocally(selected); return response.promise; });
    const removing = get().bulkRemoveEmails(removed, 'delete');
    await vi.waitFor(() => expect(bulkAction).toHaveBeenCalledOnce());
    const requestId = bulkAction.mock.calls[0][4] as string;
    emitProgress({ requestId, action: 'delete', accountId: 'account-a', emailIds: removed });
    await vi.waitFor(() => expect(ids(get().emails)).toEqual(ids(original.slice(pageSize, pageSize * 2))));

    restoreLocally(['e0']);
    response.resolve({ success: false, data: { processedIds: removed.slice(1), failedIds: ['e0'] } });
    await removing;

    expect(ids(get().emails)).toEqual(['e0', ...ids(original.slice(pageSize, pageSize * 2 - 1))]);
    expect(get().emails).toHaveLength(pageSize);
    expect(get().emailsTotal).toBe(pageSize + 4);
    expect(told).toHaveBeenCalledWith('Could not delete 1 message. Try again.');
    expect(onBulkActionProgress.mock.results[0].value).toHaveBeenCalledOnce();
  });

  it('refetches the original page after every locally moved row is rolled back', async () => {
    const { get, original, pageSize, bulkAction, removeLocally, restoreLocally, emitProgress, progressListeners } = await loadPagedSlices({ viewingAICategory: 'promotions' }, { withProgress: true });
    const response = deferred<BulkResponse>();
    const removed = ids(original.slice(0, pageSize));
    bulkAction.mockImplementationOnce(async (selected) => { removeLocally(selected); return response.promise; });
    const removing = get().bulkRemoveEmails(removed, 'delete');
    await vi.waitFor(() => expect(bulkAction).toHaveBeenCalledOnce());
    const requestId = bulkAction.mock.calls[0][4] as string;
    emitProgress({ requestId, action: 'delete', accountId: 'account-a', emailIds: removed });
    await vi.waitFor(() => expect(ids(get().emails)).toEqual(ids(original.slice(pageSize, pageSize * 2))));

    restoreLocally(removed);
    response.resolve({ success: false, data: { processedIds: [], failedIds: removed } });
    await removing;

    expect(ids(get().emails)).toEqual(removed);
    expect(get().emails).toHaveLength(pageSize);
    expect(get().emailsTotal).toBe(original.length);
    expect(progressListeners.size).toBe(0);
  });

  it.each(['accepted', 'failed'])('keeps a second pending deletion hidden during the first final refill, then handles its %s response', async (outcome) => {
    const { get, original, pageSize, bulkAction, removeLocally, emitProgress, progressListeners, onBulkActionProgress } = await loadPagedSlices({ viewingAICategory: 'promotions' }, { withProgress: true });
    const firstResponse = deferred<BulkResponse>();
    const secondResponse = deferred<BulkResponse>();
    const firstIds = ids(original.slice(0, pageSize));
    const secondIds = ids(original.slice(pageSize, pageSize * 2));
    bulkAction
      .mockImplementationOnce(async (selected) => { removeLocally(selected); return firstResponse.promise; })
      // The second request is waiting before its local mutation/progress event.
      .mockImplementationOnce(async () => secondResponse.promise);
    const firstRemoval = get().bulkRemoveEmails(firstIds, 'delete');
    await vi.waitFor(() => expect(bulkAction).toHaveBeenCalledOnce());
    const firstRequestId = bulkAction.mock.calls[0][4] as string;
    emitProgress({ requestId: firstRequestId, action: 'delete', accountId: 'account-a', emailIds: firstIds });
    await vi.waitFor(() => expect(ids(get().emails)).toEqual(secondIds));

    const secondRemoval = get().bulkRemoveEmails(secondIds, 'delete');
    await vi.waitFor(() => expect(bulkAction).toHaveBeenCalledTimes(2));
    expect(get().emails).toEqual([]);
    const secondRequestId = bulkAction.mock.calls[1][4] as string;
    firstResponse.resolve({ success: true, data: { processedIds: firstIds, failedIds: [] } });
    await firstRemoval;

    // The backend still returns the second batch here. Its ongoing optimistic
    // deletion must survive a final page read belonging to the first batch.
    expect(get().emails.some((email: any) => secondIds.includes(email.id))).toBe(false);
    expect(progressListeners.size).toBe(1);

    if (outcome === 'accepted') {
      removeLocally(secondIds);
      emitProgress({ requestId: secondRequestId, action: 'delete', accountId: 'account-a', emailIds: secondIds });
      await vi.waitFor(() => expect(ids(get().emails)).toEqual(ids(original.slice(pageSize * 2))));
      secondResponse.resolve({ success: true, data: { processedIds: secondIds, failedIds: [] } });
      await secondRemoval;
      expect(ids(get().emails)).toEqual(ids(original.slice(pageSize * 2)));
      expect(get().emailsTotal).toBe(3);
    } else {
      secondResponse.resolve({ success: false, data: { processedIds: [], failedIds: secondIds } });
      await secondRemoval;
      expect(ids(get().emails)).toEqual(secondIds);
      expect(get().emailsTotal).toBe(pageSize + 3);
    }
    expect(progressListeners.size).toBe(0);
    expect(onBulkActionProgress.mock.results[0].value).toHaveBeenCalledOnce();
    expect(onBulkActionProgress.mock.results[1].value).toHaveBeenCalledOnce();
  });
});

// Main answers a move of several messages when the mail server has followed, and
// says before that they stand in the folder here.
describe('Move to folder of several, while the mail server is slow', () => {
  const inFolder = { selectedFolderId: 'sent' };
  const everyFolder = { selectedFolderId: null, selectedVirtualFolder: 'virtual-all' };
  async function openPage(view: Record<string, any>, { leaves = true, withProgress = true } = {}) {
    const paged = await loadPagedSlices(view, { withProgress });
    const response = deferred<BulkResponse>();
    const place = vi.fn(async (moved: string[], ..._request: unknown[]): Promise<BulkResponse> => {
      if (leaves) paged.removeLocally(moved);
      return response.promise;
    });
    Object.assign((globalThis as any).window.electronAPI.emails, { bulkMoveToFolder: place, bulkCopyToFolder: place });
    const page = ids(paged.original.slice(0, paged.pageSize));
    const requestId = () => place.mock.calls[0][3] as string;
    return { ...paged, response, place, page, requestId, told: await toldInNotices() };
  }

  // THE regression: the page was empty, under "1-70 of 70", until the server was through.
  it.each([['a folder', inFolder], ['a category', { viewingAICategory: 'promotions' }], ['the Inbox', {}]])(
    'fills the page of %s again as soon as the mail stands in its new folder', async (_name, view) => {
      const { get, original, pageSize, page, pageFetch, place, requestId, response, emitProgress, progressListeners } = await openPage(view);
      const moving = get().bulkMoveToFolder(page, 'projects');
      await vi.waitFor(() => expect(place).toHaveBeenCalledExactlyOnceWith(page, 'projects', 'account-a', expect.any(String)));
      expect(get().emails).toEqual([]);

      // Another request's word, or another action's, says nothing about this one.
      emitProgress({ requestId: 'another', action: 'move', emailIds: page });
      emitProgress({ requestId: requestId(), action: 'delete', emailIds: page });
      await Promise.resolve();
      expect(pageFetch).toHaveBeenCalledTimes(1);
      get().loadFolders.mockClear();

      emitProgress({ requestId: requestId(), action: 'move', accountId: 'account-a', emailIds: page });
      await vi.waitFor(() => expect(ids(get().emails)).toEqual(ids(original.slice(pageSize, pageSize * 2))));
      expect(progressListeners.size).toBe(1); // no answer yet
      expect(get().loadFolders).toHaveBeenCalled(); // the numbers beside the folders do not wait either

      response.resolve({ success: true, data: { processedIds: page, failedIds: [] } });
      await moving;
      expect(ids(get().emails)).toEqual(ids(original.slice(pageSize, pageSize * 2)));
      expect(get().emailsTotal).toBe(pageSize + 3);
      expect(progressListeners.size).toBe(0);
    });

  // Breaks: in a list of every folder moved mail is still listed; left out until
  // the answer, a whole page of it would leave nothing on screen.
  it('shows the moved mail itself where the list has every folder', async () => {
    const { get, page, requestId, response, emitProgress, place } = await openPage(everyFolder, { leaves: false });
    const moving = get().bulkMoveToFolder(page, 'projects');
    await vi.waitFor(() => expect(place).toHaveBeenCalledOnce());
    emitProgress({ requestId: requestId(), action: 'move', emailIds: page });
    await vi.waitFor(() => expect(ids(get().emails)).toEqual(page));
    response.resolve({ success: true, data: { processedIds: page, failedIds: [] } });
    await moving;
    expect(ids(get().emails)).toEqual(page);
  });

  // Breaks: mail that is listed all along is there twice after a refusal.
  it('lists refused mail once where the list has every folder', async () => {
    const { get, page, requestId, response, emitProgress, place } = await openPage(everyFolder, { leaves: false });
    const moving = get().bulkMoveToFolder(page, 'projects');
    await vi.waitFor(() => expect(place).toHaveBeenCalledOnce());
    emitProgress({ requestId: requestId(), action: 'move', emailIds: page });
    await vi.waitFor(() => expect(ids(get().emails)).toEqual(page));
    response.resolve({ success: false, data: { processedIds: page.slice(2), failedIds: page.slice(0, 2) } });
    await moving;
    expect(ids(get().emails)).toEqual(page);
  });

  // Breaks: mail the server would not move is missing from the refilled page, is
  // listed twice, or nobody is told.
  it('puts refused mail back into the page it had filled', async () => {
    const { get, original, pageSize, page, requestId, response, emitProgress, restoreLocally, place, told } = await openPage(inFolder);
    const moving = get().bulkMoveToFolder(page, 'projects');
    await vi.waitFor(() => expect(place).toHaveBeenCalledOnce());
    emitProgress({ requestId: requestId(), action: 'move', emailIds: page });
    await vi.waitFor(() => expect(get().emails).toHaveLength(pageSize));

    restoreLocally(page);
    response.resolve({ success: false, error: 'The mail server did not accept this change.', data: { processedIds: [], failedIds: page } });
    await moving;

    expect(ids(get().emails)).toEqual(page);
    expect(get().emailsTotal).toBe(original.length);
    expect(told).toHaveBeenCalledExactlyOnceWith(`${pageSize} of ${pageSize} messages stayed where they were. The mail server did not accept this change.`);
  });

  // Breaks: a page that cannot be read while the server works leaves the move without an end.
  it('settles the move when the page could not be read meanwhile, and stops listening when the request fails', async () => {
    const { get, set, page, requestId, response, emitProgress, place, progressListeners, told } = await openPage({ viewingAICategory: 'promotions' });
    const goToEmailPage = get().goToEmailPage;
    const moving = get().bulkMoveToFolder(page, 'projects');
    await vi.waitFor(() => expect(place).toHaveBeenCalledOnce());
    set({ goToEmailPage: vi.fn(async () => { throw new Error('locked'); }) });
    emitProgress({ requestId: requestId(), action: 'move', emailIds: page });
    await vi.waitFor(() => expect(get().goToEmailPage).toHaveBeenCalled());
    set({ goToEmailPage });
    response.reject(new Error('gone'));
    await moving;
    expect(progressListeners.size).toBe(0);
    expect(told).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/stayed where they were\. Could not move/));
  });

  // Breaks: a window whose main tells nothing before its answer cannot move several messages.
  it('waits for the answer where nothing is told before', async () => {
    const { get, original, pageSize, page, response, place } = await openPage(inFolder, { withProgress: false });
    response.resolve({ success: true, data: { processedIds: page, failedIds: [] } });
    await get().bulkMoveToFolder(page, 'projects');
    expect(place).toHaveBeenCalledExactlyOnceWith(page, 'projects', 'account-a');
    expect(ids(get().emails)).toEqual(ids(original.slice(pageSize, pageSize * 2)));
  });

  describe('Copy to folder of several', () => {
    // Breaks: the number beside the folder waits for a slow server, or the copied mail leaves the list.
    it('shows the folder\'s new number at once, and leaves the mail where it is', async () => {
      const { get, page, requestId, response, emitProgress, place } = await openPage(inFolder, { leaves: false });
      const copying = get().bulkCopyToFolder(page.slice(0, 2), 'projects');
      await vi.waitFor(() => expect(place).toHaveBeenCalledOnce());
      emitProgress({ requestId: requestId(), action: 'copy', emailIds: page.slice(0, 2) });
      expect(get().loadFolders).toHaveBeenCalledOnce();
      expect(ids(get().emails)).toEqual(page);
      response.resolve({ success: true, data: { processedIds: page.slice(0, 2), failedIds: [] } });
      await copying;
      expect(ids(get().emails)).toEqual(page);
    });

    // Breaks: a box comes up long after the click and does not say what was not
    // done, or for how many messages.
    it.each<[string, BulkResponse, string]>([
      ['all of them', { success: false, error: 'The mail server did not accept this change.', data: { processedIds: [], failedIds: ['e0', 'e1'] } }, 'Could not copy 2 messages. The mail server did not accept this change.'],
      ['one of them', { success: false, error: 'The mail server did not accept this change.', data: { processedIds: ['e0'], failedIds: ['e1'] } }, 'Could not copy 1 message. The mail server did not accept this change.'],
      ['some, without a reason', { success: false, data: { processedIds: ['e0'], failedIds: ['e1'] } }, 'Could not copy 1 message. Try again.'],
      ['the request as a whole', { success: false, error: 'This account is not available.' }, 'This account is not available.'],
      ['the request, without a word', { success: false }, 'Could not copy the email to that folder. Try again.'],
    ])('says what was refused: %s', async (_what, answer, said) => {
      const { get, response, told } = await openPage(inFolder, { leaves: false });
      response.resolve(answer);
      await get().bulkCopyToFolder(['e0', 'e1'], 'projects');
      expect(told).toHaveBeenCalledExactlyOnceWith(said);
    });
  });
});

describe('bulkRemoveEmails section and search refill', () => {
  it('releases a stale section page request without replacing a newly opened full-section view', async () => {
    const { get, set, original, pageSize, pageFetch } = await loadPagedSlices();
    set({ inboxType: 'important_first', inboxSections: [{ id: 'primary', filter: 'important', maxItems: 25 }] });
    await get().loadSectionEmails('primary');
    const originalSectionRows = get().sectionData.primary.emails;
    const stalePage = deferred<{ success: boolean; data: any[] }>();
    pageFetch.mockReturnValueOnce(stalePage.promise);
    const paging = get().goToSectionPage('primary', 1);
    expect(get().sectionLoading.has('primary')).toBe(true);

    const fullSectionRows = [row('full-section-result')];
    set({ viewingSection: 'important', emails: fullSectionRows });
    stalePage.resolve({ success: true, data: original.slice(pageSize, pageSize * 2) });
    await paging;

    expect(get().sectionLoading.has('primary')).toBe(false);
    expect(get().sectionData.primary.emails).toBe(originalSectionRows);
    expect(get().emails).toBe(fullSectionRows);
  });

  it('keeps the refilled section rows when an older background section reload finishes last', async () => {
    const { get, set, original, pageSize, pageFetch } = await loadPagedSlices();
    set({ inboxType: 'important_first', inboxSections: [{ id: 'primary', filter: 'important', maxItems: 25 }] });
    await get().loadSectionEmails('primary');
    const staleSections = deferred<{ success: boolean; data: any[] }>();
    pageFetch.mockReturnValueOnce(staleSections.promise);
    const refreshing = get().loadAllSections();
    // Existing-data background reloads have no spinner for the action to await.
    expect(get().loadingEmails).toBe(false);
    expect(get().sectionData.primary.loading).toBe(false);
    expect(get().sectionLoading.size).toBe(0);

    await get().bulkRemoveEmails(ids(original.slice(0, pageSize)), 'delete');
    const nextRows = ids(original.slice(pageSize, pageSize * 2));
    expect(ids(get().sectionData.primary.emails)).toEqual(nextRows);
    staleSections.resolve({ success: true, data: original.slice(0, pageSize) });
    await refreshing;

    expect(ids(get().sectionData.primary.emails)).toEqual(nextRows);
    expect(ids(get().emails)).toEqual(nextRows);
    expect(get().sectionData.primary.total).toBe(pageSize + 3);
  });

  it('reloads a section preview after deleting its visible rows', async () => {
    const original = Array.from({ length: 25 }, (_, index) => row(`e${index}`));
    const section = { emails: original, threads: [], offset: 25, hasMore: true, total: 51, loading: false, page: 0 };
    const { actions, get, set } = await loadSlice({
      emails: original, selectedVirtualFolder: null, selectedFolderId: 'inbox', inboxType: 'important_first',
      inboxSections: [{ id: 'primary', filter: 'important', maxItems: 25 }], sectionData: { primary: section },
    });
    const next = [row('next-important')];
    get().loadSectionEmails.mockImplementation(async () => set({ sectionData: { primary: { ...section, emails: next, total: 26 } }, emails: next }));

    await actions.bulkRemoveEmails(ids(original), 'delete');

    expect(get().loadSectionEmails).toHaveBeenCalledWith('primary');
    expect(ids(get().sectionData.primary.emails)).toEqual(['next-important']);
    expect(get().goToEmailPage).not.toHaveBeenCalled();
  });

  it('waits for a loading section before refilling its preview', async () => {
    const section = { emails: [row('e1')], threads: [], offset: 1, hasMore: true, total: 30, loading: true, page: 0 };
    const { actions, get, set } = await loadSlice({
      selectedVirtualFolder: null, selectedFolderId: 'inbox', inboxType: 'important_first',
      inboxSections: [{ id: 'primary', filter: 'important', maxItems: 25 }], sectionData: { primary: section },
      sectionLoading: new Set(['primary']),
    });
    const removing = actions.bulkRemoveEmails(['e1'], 'delete');
    await vi.waitFor(() => expect(get().refreshUnreadSummary).toHaveBeenCalled());
    expect(get().loadSectionEmails).not.toHaveBeenCalled();

    set({ sectionLoading: new Set(), sectionData: { primary: { ...section, loading: false } } });
    await removing;
    expect(get().loadSectionEmails).toHaveBeenCalledWith('primary');
  });

  it('refills the active search page while preserving the query', async () => {
    const { actions, get, set } = await loadSlice({ emails: [], searchResults: [row('e1')], searchQuery: 'receipt', searchPage: 1, searchTotal: 50 });
    get().goToSearchPage.mockImplementation(async (page: number) => set({ searchResults: [row('next-result')], searchPage: page, searchTotal: 49 }));
    await actions.bulkRemoveEmails(['e1'], 'delete');
    expect(get().goToSearchPage).toHaveBeenCalledWith(1);
    expect(get().searchQuery).toBe('receipt');
    expect(ids(get().searchResults)).toEqual(['next-result']);
    expect(get().goToEmailPage).not.toHaveBeenCalled();
  });

  it('returns an empty later search page to its first page', async () => {
    const { actions, get, set } = await loadSlice({ emails: [], searchResults: [row('e1')], searchQuery: 'receipt', searchPage: 1 });
    get().goToSearchPage.mockImplementation(async (page: number) => set({ searchResults: page === 0 ? [row('first-result')] : [], searchPage: page }));
    await actions.bulkRemoveEmails(['e1'], 'delete');
    expect(get().goToSearchPage).toHaveBeenNthCalledWith(1, 1);
    expect(get().goToSearchPage).toHaveBeenNthCalledWith(2, 0);
    expect(ids(get().searchResults)).toEqual(['first-result']);
  });

  it('does not refill the original search after the user changes search pages', async () => {
    const { actions, get, set } = await loadSlice({ emails: [], searchResults: [row('e1')], searchQuery: 'receipt', searchPage: 0, searching: true });
    const removing = actions.bulkRemoveEmails(['e1'], 'delete');
    await vi.waitFor(() => expect(get().refreshUnreadSummary).toHaveBeenCalled());
    const newPage = [row('next-search-page')];
    set({ searchPage: 1, searchResults: newPage });
    await removing;
    expect(get().searchResults).toBe(newPage);
    expect(get().goToSearchPage).not.toHaveBeenCalled();
  });
});

describe('bulkRemoveEmails: which messages of a conversation an action takes', () => {
  const folders = [{ id: 'inbox', path: 'INBOX' }, { id: 'sent', path: 'Sent', specialUse: '\\Sent' }, { id: 'trash', path: 'Trash', specialUse: '\\Trash' }];
  const inbox = row('received', 'account-a', { threadId: 't1' });
  const sent = row('reply', 'account-a', { threadId: 't1', tags: '|Sent|' });
  const trashed = row('trashed', 'account-a', { threadId: 't1', tags: '|Trash|' });
  const load = (view: Record<string, any>) => loadSlice({
    folders, selectedVirtualFolder: null, emails: [inbox, sent, trashed], threadEmails: [inbox, sent, trashed], ...view,
  });

  // Breaks: "Permanently delete 3 messages?" while two of them only go to
  // Trash, or the Inbox part of the conversation is thrown away with it.
  it('in Trash, deletes forever only what is in Trash, and asks about exactly that', async () => {
    const { actions, get, bulkAction } = await load({ selectedFolderId: 'trash' });
    await actions.bulkRemoveEmails(['received', 'reply', 'trashed'], 'delete');
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "Permanently delete 1 message? This can't be undone." }));
    expect(bulkAction).toHaveBeenCalledExactlyOnceWith(['trashed'], 'delete', 'account-a', true);
    expect(ids(get().threadEmails)).toEqual(['received', 'reply']);
  });

  // Breaks: archiving a conversation from Trash takes its Inbox mail with it.
  it('in Trash, every other action too takes only what is in Trash', async () => {
    const { actions, bulkAction } = await load({ selectedFolderId: 'trash' });
    await actions.bulkRemoveEmails(['received', 'reply', 'trashed'], 'archive');
    expect(bulkAction).toHaveBeenCalledExactlyOnceWith(['trashed'], 'archive', 'account-a', false);
  });

  // Breaks: Delete in the Inbox deletes forever what the user had already put
  // in Trash (or asks "forever" about the whole conversation), or leaves the
  // user's own replies behind so the conversation comes back.
  it('elsewhere, Delete leaves alone what is in Trash already and takes Sent copies', async () => {
    const { actions, get, bulkAction } = await load({ selectedFolderId: 'inbox' });
    await actions.bulkRemoveEmails(['received', 'reply', 'trashed'], 'delete');
    expect(confirm).not.toHaveBeenCalled();
    expect(bulkAction).toHaveBeenCalledExactlyOnceWith(['received', 'reply'], 'delete', 'account-a', false);
    expect(ids(get().emails)).toEqual(['trashed']);
  });

  // Breaks: mail in Trash found by a search cannot be deleted, or is deleted
  // forever without a question.
  it('asks "forever" when everything chosen is in Trash, also outside the Trash view', async () => {
    const { actions, bulkAction } = await load({ selectedFolderId: null, searchQuery: 'invoice', searchResults: [{ ...trashed, tags: '', folderId: 'trash' }], emails: [], threadEmails: [] });
    await actions.bulkRemoveEmails(['trashed'], 'delete');
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ confirmLabel: 'Delete forever' }));
    expect(bulkAction).toHaveBeenCalledExactlyOnceWith(['trashed'], 'delete', 'account-a', true);
  });

  // Breaks: a message the list no longer holds is skipped in Trash without a
  // word, or a label called "Trash Pandas" counts as Trash.
  it('goes by the view for a message it knows nothing about, and by the real folder otherwise', async () => {
    const { actions, bulkAction } = await load({ selectedFolderId: 'trash' });
    await actions.bulkRemoveEmails(['unknown'], 'delete');
    expect(bulkAction).toHaveBeenCalledExactlyOnceWith(['unknown'], 'delete', 'account-a', true);
    await actions.bulkRemoveEmails(['received'], 'delete'); // nothing of it is in Trash
    expect(bulkAction).toHaveBeenCalledTimes(1);

    const label = await load({ selectedFolderId: 'inbox', folders: [...folders, { id: 'pandas', path: 'Trash Pandas' }], emails: [row('panda', 'account-a', { tags: '|INBOX|Trash Pandas|' })] });
    await label.actions.bulkRemoveEmails(['panda'], 'delete');
    expect(label.bulkAction).toHaveBeenCalledExactlyOnceWith(['panda'], 'delete', 'account-a', false);
  });
});
