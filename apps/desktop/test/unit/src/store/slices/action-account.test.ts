import { inspect } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { listedFolderId } from '../../../../../src/store/listed-folder';
import type { EmailStore } from '../../../../../src/store/types';
import { toldInNotices } from '../../../../helpers/action-notices';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(900) });

// Which mailbox an action goes to, and what the window does with the answer.
//
// THE regression: opening another account's email in "All Inboxes" left its
// account in the store. Back in a normal folder, whose rows carry no account,
// every archive, delete, star or report was sent to that other mailbox, found
// nothing there, and was answered as done. The rows vanished and came back.

type Answer = { success: boolean; error?: string; gone?: boolean; data?: { processedIds?: string[]; failedIds?: string[]; skippedIds?: string[] } };

const row = (id: string, over: Record<string, unknown> = {}) => ({ id, threadId: `t-${id}`, date: 1000 - Number(id.replace(/\D/g, '') || 0), tags: '|INBOX|', folderId: 'inbox', ...over });

async function open(seed: Record<string, unknown> = {}) {
  vi.resetModules();
  const answer = vi.fn(async (..._args: unknown[]): Promise<Answer> => ({ success: true }));
  const thread = vi.fn(async (..._args: unknown[]) => ({ success: true, data: [] as unknown[] }));
  const named = {
    archive: vi.fn(answer), moveToSpam: vi.fn(answer), moveFromSpam: vi.fn(answer), moveToTrash: vi.fn(answer), markRead: vi.fn(answer),
    markStarred: vi.fn(answer), moveToFolder: vi.fn(answer), copyToFolder: vi.fn(answer), bulkMoveToFolder: vi.fn(answer), bulkCopyToFolder: vi.fn(answer),
    bulkAction: vi.fn(async (ids: string[], ..._rest: unknown[]): Promise<Answer> => ({ success: true, data: { processedIds: ids, failedIds: [] } })),
    fetchBody: vi.fn(async (..._args: unknown[]) => ({ success: true, data: { rawBody: '' } })),
    // The list is read again after an action. This mailbox has no database behind
    // it, so that read cannot be done, and the rows on screen are the test's own.
    listBySection: vi.fn(async (..._args: unknown[]) => ({ success: false })), list: vi.fn(async (..._args: unknown[]) => ({ success: false })),
  };
  // Every read the views make answers "nothing"; only what a test names matters.
  const reads = new Proxy({}, { get: () => vi.fn(async () => ({ success: true, data: [] })) });
  const emails = new Proxy(named as Record<string, unknown>, { get: (target, key: string) => target[key] ?? (key === 'onBulkActionProgress' ? undefined : vi.fn(async () => ({ success: true, data: [] }))) });
  const trusted = vi.fn(async (_accountId?: string) => ({ success: true, data: [] }));
  const accounts = { unifiedSection: vi.fn(async (..._args: unknown[]) => ({ success: false })), unifiedSectionCounts: vi.fn(async (..._args: unknown[]) => ({ success: false })) };
  const electronAPI = new Proxy({ emails, accounts, spam: { listTrustedSenders: trusted }, threads: { get: thread, getEmails: thread } } as Record<string, unknown>, { get: (target, key: string) => target[key] ?? reads });
  vi.stubGlobal('window', { electronAPI, setTimeout, clearTimeout });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  const [{ createStore }, { createEmailsSlice }, { createEmailActionsSlice }, { createSearchAISlice }] = await Promise.all([
    import('zustand/vanilla'), import('../../../../../src/store/slices/emails-slice'),
    import('../../../../../src/store/slices/email-actions-slice'), import('../../../../../src/store/slices/search-ai-slice'),
  ]);
  const store = createStore<EmailStore>((...a) => ({
    ...createEmailsSlice(...a), ...createEmailActionsSlice(...a), ...createSearchAISlice(...a),
    activeAccountId: 'mine', accounts: [{ id: 'mine' }, { id: 'other' }], connected: true,
    folders: [{ id: 'inbox', path: 'INBOX', specialUse: '\\Inbox' }, { id: 'trash', path: 'Trash', specialUse: '\\Trash' }, { id: 'f1', path: 'Projects' }],
    selectedFolderId: 'inbox', inboxType: 'default', inboxSections: [], syncingFolders: new Set(), connectionStatus: 'disconnected',
    loadFolders: vi.fn(async () => {}), refreshCategoryCounts: vi.fn(async () => {}), refreshUnreadSummary: vi.fn(async () => {}),
    loadThread: vi.fn(async () => {}), goToEmailPage: vi.fn(async () => {}),
    ...seed,
  } as unknown as EmailStore));
  return { store, get: store.getState, set: store.setState, emails: named, told: await toldInNotices(), trusted };
}

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the account an action names', () => {
  it('is the active account for a folder row, also after another account\'s email was open', async () => {
    const { get } = await open({ emails: [row('e1'), row('e2', { accountId: 'other' })], viewAccountId: 'other', selectedEmailId: 'e2' });
    expect(get()._accountIdFor('e1')).toBe('mine'); // not viewAccountId: it is the open email's
    expect(get()._accountIdFor('e2')).toBe('other');
    expect(get()._accountIdFor('not-loaded')).toBe('mine');
  });

  // Breaks: a reply of the other account's open conversation is archived in mine.
  it('is the open conversation\'s for its messages, which carry no account', async () => {
    const { get } = await open({ emails: [row('e2', { accountId: 'other' })], threadEmails: [row('x1'), row('x2')], threadAccountId: 'other', selectedEmailId: 'e2', viewAccountId: 'other' });
    expect(get()._accountIdFor('x1')).toBe('other');
    // Before the thread names its account, the open email's account stands for it.
    const early = await open({ emails: [], threadEmails: [row('x1')], threadAccountId: null, selectedEmailId: 'x1', viewAccountId: 'other' });
    expect(early.get()._accountIdFor('x1')).toBe('other');
    const listed = await open({ emails: [], selectedEmailId: 'e9', viewAccountId: 'other' });
    expect(listed.get()._accountIdFor('e9')).toBe('other');
  });

  it.each<[string, (s: EmailStore) => unknown]>([
    ['a folder', (s) => s.selectFolder('f1')],
    ['a section page', (s) => s.openSectionFullPage('unread', 'Unread')],
    ['All Email', (s) => s.loadAllEmails()],
    ['Important', (s) => s.loadImportantEmails()],
    ['Starred', (s) => s.loadStarredEmails()],
    ['All Inboxes', (s) => s.selectUnifiedInbox()],
    ['Snoozed', (s) => s.loadSnoozedEmails()],
    ['Outbox', (s) => s.showOutbox()],
    ['Follow-ups', (s) => s.showFollowUps()],
    ['a label', (s) => s.showLabel('Bills')],
    ['a category', (s) => s.loadAICategoryEmails('promotions')],
    ['no email', (s) => s.clearSelectedEmail()],
  ])('is forgotten when the user goes to %s', async (_view, go) => {
    const { get } = await open({ emails: [row('e2', { accountId: 'other' })], selectedEmailId: 'e2', viewAccountId: 'other' });
    void go(get());
    expect(get().viewAccountId).toBeNull();
  });

  // Breaks: after a delete in "All Inboxes" the next email, of another account,
  // is loaded from (and acted on in) the account of the one just deleted.
  it('follows to the next email when the open one is taken away', async () => {
    const { get } = await open({
      emails: [row('e1', { accountId: 'other' }), row('e2', { accountId: 'mine' }), row('e3', { accountId: 'other' })], selectedEmailId: 'e1', viewAccountId: 'other',
      selectedFolderId: null, selectedVirtualFolder: 'virtual-unified',
    });
    await get().archiveEmail('e1');
    expect(get()).toMatchObject({ selectedEmailId: 'e2', viewAccountId: 'mine' });
    await get().archiveEmail('e2');
    expect(get()).toMatchObject({ selectedEmailId: 'e3', viewAccountId: 'other' });
    await get().bulkRemoveEmails(['e3'], 'archive');
    expect(get()).toMatchObject({ selectedEmailId: null, viewAccountId: null });
  });

  // Breaks: after a snooze in "All Inboxes" the next email's conversation is
  // read from the mailbox of the one just snoozed, and stays empty.
  it('follows to the next email after a snooze too', async () => {
    const read = vi.fn();
    const { get } = await open({
      emails: [row('e1', { accountId: 'other' }), row('e2', { accountId: 'mine' })], selectedEmailId: 'e1', viewAccountId: 'other',
      selectedFolderId: null, selectedVirtualFolder: 'virtual-unified', loadThread: vi.fn(async () => { read(get().viewAccountId); }),
    });
    await get().snoozeEmails(['e1'], 2_000_000_000);
    expect(get()).toMatchObject({ selectedEmailId: 'e2', viewAccountId: 'mine' });
    expect(read).toHaveBeenCalledExactlyOnceWith('mine');
    // Snoozing a row that is not the open one leaves the open one alone.
    const listed = await open({ emails: [row('e1'), row('e2', { accountId: 'other' })], selectedEmailId: 'e2', viewAccountId: 'other' });
    await listed.get().snoozeEmails(['e1'], 2_000_000_000);
    expect(listed.get()).toMatchObject({ selectedEmailId: 'e2', viewAccountId: 'other' });
  });
});

describe('every action takes the account before the row leaves the screen', () => {
  // Breaks: the account is asked for after the row is gone, and the action goes
  // to the active account, which does not have the message.
  it.each<[string, keyof Awaited<ReturnType<typeof open>>['emails'], (s: EmailStore) => unknown, unknown[]]>([
    ['Archive', 'archive', (s) => s.archiveEmail('e1'), ['e1', 'other']],
    ['Report spam', 'moveToSpam', (s) => s.moveToSpam('e1'), ['e1', 'other']],
    ['Not spam', 'moveFromSpam', (s) => s.moveFromSpam('e1'), ['e1', 'other']],
    ['Move', 'moveToFolder', (s) => s.moveEmailToFolder('e1', 'f1'), ['e1', 'f1', 'other']],
    ['Copy', 'copyToFolder', (s) => s.copyEmailToFolder('e1', 'f1'), ['e1', 'f1', 'other']],
    ['Move of several', 'bulkMoveToFolder', (s) => s.bulkMoveToFolder(['e1', 'e3', 'e1'], 'f1'), [['e1', 'e3'], 'f1', 'other']],
    ['Copy of several', 'bulkCopyToFolder', (s) => s.bulkCopyToFolder(['e1', 'e3'], 'f1'), [['e1', 'e3'], 'f1', 'other']],
  ])('%s', async (_name, method, act, args) => {
    const { get, emails, told } = await open({ emails: [row('e1', { accountId: 'other' }), row('e2'), row('e3', { accountId: 'other' })] });
    await act(get());
    expect(emails[method]).toHaveBeenCalledExactlyOnceWith(...args);
    expect(told).not.toHaveBeenCalled();
  });
});

describe('a refused action', () => {
  const actions: Array<[string, 'archive' | 'moveToSpam' | 'moveFromSpam' | 'moveToFolder', (s: EmailStore) => unknown]> = [
    ['Archive', 'archive', (s) => s.archiveEmail('e1')],
    ['Report spam', 'moveToSpam', (s) => s.moveToSpam('e1')],
    ['Not spam', 'moveFromSpam', (s) => s.moveFromSpam('e1')],
    ['Move', 'moveToFolder', (s) => s.moveEmailToFolder('e1', 'f1')],
  ];
  const view = () => ({ emails: [row('e1', { accountId: 'other' }), row('e2')], threadEmails: [row('e1')], threadAccountId: 'other', selectedEmailId: 'e1', highlightedEmailId: 'e1', viewAccountId: 'other' });

  // Breaks: "nothing happened" with the reason in a log nobody reads; or the
  // user is left on the next email while the first one is back in the list.
  it.each(actions)('%s brings the row and the open email back, and says why', async (_name, method, act) => {
    const { get, emails, told } = await open(view());
    emails[method].mockResolvedValueOnce({ success: false, error: 'This account has no Archive folder.' });
    await act(get());
    expect(get().emails.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(get()).toMatchObject({ selectedEmailId: 'e1', highlightedEmailId: 'e1', viewAccountId: 'other', threadAccountId: 'other' });
    expect(get().threadEmails.map((e) => e.id)).toEqual(['e1']);
    expect(told).toHaveBeenCalledExactlyOnceWith('This account has no Archive folder.');
  });

  // Breaks: a crash of the call (main restarting) loses the row without a word.
  it.each(actions)('%s: a call that fails outright is a refusal too', async (_name, method, act) => {
    const { get, emails, told } = await open(view());
    emails[method].mockRejectedValueOnce(new Error('sentinel'));
    await act(get());
    expect(get().emails.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(told).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^Could not .*Try again\.$/));
  });

  // Breaks: an email sync removed meanwhile comes back as a row that cannot be opened.
  it('leaves an email that is gone off the screen, without a message', async () => {
    const { get, emails, told } = await open(view());
    emails.archive.mockResolvedValueOnce({ success: false, error: 'Email not found', gone: true });
    await get().archiveEmail('e1');
    expect(get().emails.map((e) => e.id)).toEqual(['e2']);
    expect(told).not.toHaveBeenCalled();
  });

  // Breaks: rows of the Inbox turn up in the folder the user went to meanwhile,
  // or an email the user opened meanwhile is closed again.
  it('puts nothing into another view, and leaves an email opened meanwhile open', async () => {
    const { get, set, emails } = await open(view());
    emails.archive.mockImplementationOnce(async () => { set({ selectedFolderId: 'f1', emails: [], selectedEmailId: null }); return { success: false }; });
    await get().archiveEmail('e1');
    expect(get().emails).toEqual([]);

    const stay = await open({ ...view(), emails: [row('e1'), row('e2'), row('e3')], threadAccountId: null });
    stay.emails.archive.mockImplementationOnce(async () => { stay.set({ selectedEmailId: 'e3', threadEmails: [row('e3')] as never }); return { success: false }; });
    await stay.get().archiveEmail('e1');
    expect(stay.get().emails.map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
    expect(stay.get().selectedEmailId).toBe('e3');
    expect(stay.get().threadEmails.map((e) => e.id)).toEqual(['e3']);
  });
});

describe('a refused action on the last email of a view', () => {
  // Breaks: nothing was left to go on to, so the reader closed; the email comes
  // back in the list, but the open email and its account do not.
  it.each([['one', ['e1']], ['several', ['e1', 'e2']]])('reopens it (%s)', async (_how, ids) => {
    const { get, emails } = await open({
      emails: ids.map((id) => row(id, { accountId: 'other' })), threadEmails: [row('e1')], threadAccountId: 'other', selectedEmailId: 'e1', highlightedEmailId: 'e1', viewAccountId: 'other',
    });
    emails.archive.mockResolvedValueOnce({ success: false });
    emails.bulkAction.mockResolvedValueOnce({ success: false, data: { processedIds: [], failedIds: ids } });
    await (ids.length === 1 ? get().archiveEmail('e1') : get().bulkRemoveEmails(ids, 'archive'));
    expect(get().emails.map((e) => e.id)).toEqual(ids);
    expect(get()).toMatchObject({ selectedEmailId: 'e1', highlightedEmailId: 'e1', viewAccountId: 'other' });
    expect(get().threadEmails.map((e) => e.id)).toEqual(['e1']);
  });
});

describe('several messages at once', () => {
  // Breaks: a copy that never happened is not mentioned.
  it.each(['copyEmailToFolder', 'bulkCopyToFolder'] as const)('%s says when the call fails outright', async (action) => {
    const { get, emails, told } = await open({ emails: [row('e1'), row('e2')] });
    emails.copyToFolder.mockRejectedValue(new Error('sentinel'));
    emails.bulkCopyToFolder.mockRejectedValue(new Error('sentinel'));
    await (action === 'copyEmailToFolder' ? get().copyEmailToFolder('e1', 'f1') : get().bulkCopyToFolder(['e1', 'e2'], 'f1'));
    expect(told).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^Could not copy/));
    expect(get().emails).toHaveLength(2);
  });

  // THE regression of mail-list-19: the first one's account was used for all.
  it.each(['bulkMoveToFolder', 'bulkCopyToFolder'] as const)('%s refuses messages of two accounts and touches nothing', async (action) => {
    const { get, emails, told } = await open({ emails: [row('e1', { accountId: 'other' }), row('e2', { accountId: 'mine' })] });
    await get()[action](['e1', 'e2'], 'f1');
    expect(emails[action]).not.toHaveBeenCalled();
    expect(get().emails).toHaveLength(2);
    expect(told).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('one account at a time'));
  });

  it('a move puts only the messages back that stayed, and counts them', async () => {
    const { get, emails, told } = await open({ emails: [row('e1'), row('e2'), row('e3')] });
    emails.bulkMoveToFolder.mockResolvedValueOnce({ success: false, data: { processedIds: ['e1'], failedIds: ['e2'] } });
    await get().bulkMoveToFolder(['e1', 'e2'], 'f1');
    expect(get().emails.map((e) => e.id)).toEqual(['e2', 'e3']);
    expect(told).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^1 of 2 messages stayed where they were\./));
  });

  // Breaks: moving a conversation out of Trash also moves its message that is still in the Inbox.
  it('in Trash, Move takes only what is in Trash', async () => {
    const { get, emails } = await open({ selectedFolderId: 'trash', emails: [row('e1', { tags: '|Trash|', folderId: 'trash' }), row('e2')] });
    await get().bulkMoveToFolder(['e1', 'e2'], 'f1');
    expect(emails.moveToFolder).toHaveBeenCalledExactlyOnceWith('e1', 'f1', 'mine');
  });

  // THE regression: Trash stays the selected folder behind "Search mail" on a
  // contact. Deleting, archiving or moving what that search found did nothing
  // and said nothing, because none of it was in Trash.
  it.each<[string, (s: EmailStore) => unknown, keyof Awaited<ReturnType<typeof open>>['emails'], unknown[]]>([
    ['Delete', (s) => s.bulkRemoveEmails(['e1', 'e2'], 'delete'), 'bulkAction', [['e1', 'e2'], 'delete', 'mine', false]],
    ['Archive', (s) => s.bulkRemoveEmails(['e1', 'e2'], 'archive'), 'bulkAction', [['e1', 'e2'], 'archive', 'mine', false]],
    ['Report spam', (s) => s.bulkRemoveEmails(['e1', 'e2'], 'spam'), 'bulkAction', [['e1', 'e2'], 'spam', 'mine', false]],
    ['Move', (s) => s.bulkMoveToFolder(['e1', 'e2'], 'f1'), 'bulkMoveToFolder', [['e1', 'e2'], 'f1', 'mine']],
  ])('%s takes what a search over all folders found, also with Trash open behind it', async (_name, act, method, args) => {
    const { get, set, emails, told } = await open({ selectedFolderId: 'trash', emails: [row('e9', { tags: '|Trash|', folderId: 'trash' })], _loadSearchPage: vi.fn(async () => {}) });
    await get().search('from:anna@example.test');
    set({ searchResults: [row('e1'), row('e2')] as unknown as EmailStore['searchResults'] });
    await act(get());
    expect(emails[method]).toHaveBeenCalledExactlyOnceWith(...args);
    expect(told).not.toHaveBeenCalled();
  });

  // Breaks: a search inside Trash moves the Inbox part of a conversation too,
  // or the action does nothing and the user is not told why.
  it('a search inside Trash keeps to what is in Trash, and says when that is nothing', async () => {
    const { get, set, emails, told } = await open({ selectedFolderId: 'trash', _loadSearchPage: vi.fn(async () => {}) });
    await get().search('invoice', { folderId: 'trash' });
    set({ searchResults: [row('e1', { tags: '|Trash|', folderId: 'trash' }), row('e2')] as unknown as EmailStore['searchResults'] });
    await get().bulkMoveToFolder(['e1', 'e2'], 'f1');
    expect(emails.moveToFolder).toHaveBeenCalledExactlyOnceWith('e1', 'f1', 'mine');
    expect(told).not.toHaveBeenCalled();
    await get().bulkMoveToFolder(['e2'], 'f1');
    await get().bulkRemoveEmails(['e2'], 'archive');
    expect(emails.moveToFolder).toHaveBeenCalledTimes(1);
    expect(emails.bulkAction).not.toHaveBeenCalled();
    expect(told.mock.calls).toEqual(Array(2).fill([expect.stringContaining('no longer in Trash')]));
    // The folder rule is the open folder's again once the search is closed.
    get().clearSearch();
    expect(listedFolderId(get())).toBe('trash');
  });

  describe('a star main refuses', () => {
    const star = '|INBOX|starred|';
    const starred = (rows: EmailStore['emails']) => rows.map((e) => [e.id, (e.tags || '').includes('|starred|'), !!(e as { threadIsStarred?: boolean }).threadIsStarred]);

    // THE regression: the star stayed on (or off) on screen until the next
    // reload although main had put it back, and main's reason was not shown.
    it.each([true, false])('is put back as it was (starring: %s), with the reason, and only for what was refused', async (on) => {
      const { get, emails, told } = await open({
        emails: [row('e1', { tags: on ? '|INBOX|' : star, threadIsStarred: !on }), row('e2', { tags: on ? '|INBOX|' : star, threadIsStarred: !on })],
      });
      emails.bulkAction.mockResolvedValueOnce({ success: false, error: 'The mail server refused this.', data: { processedIds: ['e2'], failedIds: ['e1'] } });
      get().bulkMarkStarred(['e1', 'e2'], on);
      expect(starred(get().emails)).toEqual([['e1', on, on], ['e2', on, on]]);
      await vi.waitFor(() => expect(told).toHaveBeenCalledExactlyOnceWith(`Could not ${on ? 'star' : 'unstar'} 1 message. The mail server refused this.`));
      expect(starred(get().emails)).toEqual([['e1', !on, !on], ['e2', on, on]]);
    });

    // Breaks: a refused unstar leaves the conversation's other copy without its
    // star, or its row in the wrong inbox section with the counts moved.
    it('puts the whole conversation back, in its own section', async () => {
      const inboxSections = [{ id: 's', filter: 'starred' }, { id: 'r', filter: 'everything_else' }];
      const mails = [row('e1', { threadId: 't', tags: star, threadIsStarred: true }), row('e2', { threadId: 't', tags: star, threadIsStarred: true })];
      const section = (rows: unknown[], total: number) => ({ emails: rows, threads: [], offset: 0, hasMore: false, total, loading: false });
      const { get, emails, told } = await open({ emails: mails, threadEmails: mails, searchResults: mails, inboxSections, sectionData: { s: section(mails, 1), r: section([], 4) } });
      emails.bulkAction.mockRejectedValueOnce(new Error('sentinel'));
      get().bulkMarkStarred(['e1'], false);
      expect(get().sectionData).toMatchObject({ s: { total: 0, emails: [] }, r: { total: 5 } });
      await vi.waitFor(() => expect(told).toHaveBeenCalledOnce());
      for (const list of [get().emails, get().threadEmails, get().searchResults, get().sectionData.s.emails]) {
        expect(starred(list)).toEqual([['e1', true, true], ['e2', true, true]]);
      }
      expect(get().sectionData).toMatchObject({ s: { total: 1 }, r: { total: 4, emails: [] } });
    });

    // Breaks: a star the user set on another message meanwhile is taken off, or
    // the old page is changed after the user went elsewhere.
    it('leaves what the user did meanwhile alone', async () => {
      const { get, set, emails, told } = await open({ emails: [row('e1', { threadId: 't' }), row('e2', { threadId: 't' })] });
      emails.bulkAction.mockResolvedValue({ success: false, data: { processedIds: [], failedIds: ['e1'] } });
      get().bulkMarkStarred(['e1'], true);
      set({ emails: get().emails.map((e) => (e.id === 'e2' ? { ...e, tags: star } : e)) });
      await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(1));
      expect(starred(get().emails)).toEqual([['e1', false, true], ['e2', true, true]]);

      get().bulkMarkStarred(['e1'], true);
      set({ selectedFolderId: 'f1' });
      await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(2));
      expect(starred(get().emails)[0]).toEqual(['e1', true, true]);
    });
  });

  // Breaks: main's reason ("no Archive folder") is replaced by "check your connection".
  it('says main\'s reason once for all accounts', async () => {
    const { get, emails, told } = await open({ emails: [row('e1', { accountId: 'other' }), row('e2', { accountId: 'mine' })] });
    emails.bulkAction.mockImplementation(async (ids: string[]) => ({ success: false, error: 'This account has no Archive folder.', data: { processedIds: [], failedIds: ids } }));
    await get().bulkRemoveEmails(['e1', 'e2'], 'archive');
    expect(told).toHaveBeenCalledExactlyOnceWith('Could not archive 2 messages. This account has no Archive folder.');
    expect(get().emails.map((e) => e.id)).toEqual(['e1', 'e2']);
  });

  // Breaks: the user's own replies, which a report leaves alone, are shown as an
  // error; or they stay missing from a view they belong to.
  it('reads the page again for what a spam report left alone, without an error', async () => {
    const goToEmailPage = vi.fn(async () => {});
    const { get, emails, told, trusted } = await open({ emails: [row('e1', { accountId: 'other' }), row('e2', { accountId: 'other' })], goToEmailPage });
    emails.bulkAction.mockResolvedValueOnce({ success: true, data: { processedIds: [], failedIds: [], skippedIds: ['e1', 'e2'] } });
    await get().bulkRemoveEmails(['e1', 'e2'], 'spam');
    expect(told).not.toHaveBeenCalled();
    expect(goToEmailPage).toHaveBeenCalled();
    expect(trusted).not.toHaveBeenCalled();
  });

  // THE regression of security-ui-2 in the window: the sender stays "trusted"
  // (shield, remote images) until a restart, in the account that was reported.
  it('re-reads the trusted senders of every account a report touched', async () => {
    const { get, trusted } = await open({ emails: [row('e1', { accountId: 'other' }), row('e2', { accountId: 'mine' })] });
    await get().bulkRemoveEmails(['e1', 'e2'], 'spam');
    expect(trusted.mock.calls.map(([id]) => id).sort()).toEqual(['mine', 'other']);
  });
});

// All Inboxes can list the same thread id for two accounts, and stays open while
// the user goes from one inbox to another.
describe('one conversation id in two accounts', () => {
  const star = '|INBOX|starred|';
  const all = { selectedFolderId: null, selectedVirtualFolder: 'virtual-unified' };
  const stars = (rows: EmailStore['emails']) => rows.map((e) => [e.id, (e.tags || '').includes('|starred|'), !!(e as { threadIsStarred?: boolean }).threadIsStarred]);
  const twins = (tags = '|INBOX|') => [row('m1', { threadId: 't', accountId: 'mine', tags }), row('o1', { threadId: 't', accountId: 'other', tags })];
  const inboxSections = [{ id: 's', filter: 'starred' }, { id: 'r', filter: 'everything_else' }];
  const section = (rows: unknown[], total: number) => ({ emails: rows, threads: [], offset: 0, hasMore: false, total, loading: false });

  // Breaks: a star on one account's conversation shows on the other account's
  // too, and an unstar is sent for a message the user did not touch.
  it('is starred and unstarred for the row\'s own account alone', async () => {
    const { get, emails } = await open({ ...all, emails: twins(), inboxSections, sectionData: { s: section([], 0), r: section(twins(), 2) } });
    await get().markAsStarred('o1', true);
    await vi.waitFor(() => expect(emails.markStarred).toHaveBeenCalledExactlyOnceWith('o1', true, 'other'));
    expect(stars(get().emails)).toEqual([['m1', false, false], ['o1', true, true]]);
    expect(get().sectionData.s.emails.map((e) => e.id)).toEqual(['o1']);
    expect(get().sectionData.r.emails.map((e) => e.id)).toEqual(['m1']);
    await get().markMessageStarred('o1', false);
    await vi.waitFor(() => expect(emails.markStarred).toHaveBeenLastCalledWith('o1', false, 'other'));
    expect(stars(get().emails)).toEqual([['m1', false, false], ['o1', false, false]]);

    const both = await open({ ...all, emails: twins(star) });
    await both.get().markAsStarred('m1', false);
    await vi.waitFor(() => expect(both.emails.markStarred).toHaveBeenCalledExactlyOnceWith('m1', false, 'mine'));
    expect(stars(both.get().emails)).toEqual([['m1', false, false], ['o1', true, false]]);
  });

  // Breaks: the star of the open conversation is asked of the active account,
  // which has another conversation under that id.
  it('is the open conversation\'s own while it is being read', async () => {
    const { get, emails } = await open({
      ...all, emails: [row('m1', { threadId: 't', accountId: 'mine', tags: star })], threadEmails: [row('o1', { threadId: 't' }), row('o2', { threadId: 't' })], threadAccountId: 'other', selectedEmailId: 'o1', viewAccountId: 'other',
    });
    await get().markAsStarred('o2', true);
    await vi.waitFor(() => expect(emails.markStarred).toHaveBeenCalledExactlyOnceWith('o2', true, 'other'));
    expect(stars(get().threadEmails)).toEqual([['o1', false, true], ['o2', true, true]]);
  });

  // THE regression: a refused star put the whole view back as it was when the
  // star was clicked, so the rows of All Inboxes were written into the inbox the
  // user had gone to, and mail that had arrived meanwhile disappeared.
  it.each(['answer', 'throw'] as const)('a refused star puts back the star, never the view (%s)', async (how) => {
    const refuse = async (emails: { markStarred: ReturnType<typeof vi.fn> }) => {
      if (how === 'throw') emails.markStarred.mockRejectedValueOnce(new Error('sentinel'));
      else emails.markStarred.mockResolvedValueOnce({ success: false });
    };
    const arrived = row('m9', { accountId: 'mine' });
    const { get, set, emails } = await open({ ...all, emails: twins(), inboxSections, sectionData: { s: section([], 0), r: section(twins(), 2) } });
    await refuse(emails);
    await get().markAsStarred('o1', true);
    set({ emails: [arrived, ...get().emails] as EmailStore['emails'] });
    await vi.waitFor(() => expect(get().loadFolders).toHaveBeenCalledOnce());
    expect(stars(get().emails)).toEqual([['m9', false, false], ['m1', false, false], ['o1', false, false]]);
    expect(get().sectionData).toMatchObject({ s: { emails: [], total: 0 }, r: { total: 2 } });
    expect(get().sectionData.r.emails.map((e) => e.id).sort()).toEqual(['m1', 'o1']);

    const left = await open({ ...all, emails: twins() });
    await refuse(left.emails);
    await left.get().markAsStarred('o1', true);
    left.set({ selectedVirtualFolder: null, selectedFolderId: 'inbox', emails: [arrived] as EmailStore['emails'], sectionData: {} });
    await vi.waitFor(() => expect(left.get().loadFolders).toHaveBeenCalledOnce());
    expect(left.get().emails.map((e) => e.id)).toEqual(['m9']);
    expect(left.get().sectionData).toEqual({});
  });
});

describe('snooze and bodies in All Inboxes', () => {
  const rows = () => [row('e1', { accountId: 'other', tags: '|INBOX|snoozed|' }), row('e2', { accountId: 'mine' }), row('e3')];

  // Breaks: a snooze of another account's mail is looked for in the active
  // account, and the mail is back in the list a moment later.
  it('snooze and unsnooze in the account the row is from', async () => {
    const { get } = await open({ emails: rows(), _reloadCurrentView: vi.fn(async () => {}) });
    const set = vi.fn(async (..._args: unknown[]) => ({ success: true }));
    const remove = vi.fn(async (..._args: unknown[]) => ({ success: true }));
    (window.electronAPI as unknown as Record<string, unknown>).snooze = { set, remove };
    await get().unsnoozeEmails(['e1']);
    expect(remove).toHaveBeenCalledExactlyOnceWith('e1', 'other');
    expect(get().emails[0].tags).toBe('|INBOX|');
    await get().snoozeEmails(['e1'], 2_000_000_000);
    expect(set).toHaveBeenCalledExactlyOnceWith('e1', 2_000_000_000, 'other');
  });

  // Breaks: the texts of every account but the active one never load ahead; or
  // one account that is offline stops those of the others, or leaves them
  // marked as loading for good.
  it('asks each account for the texts of its own rows', async () => {
    const { get } = await open({ emails: rows(), loadingBodies: new Set(), failedBodies: new Set() });
    const fetchBodiesBatch = vi.fn(async (ids: string[], accountId?: string) => (accountId === 'other' ? { success: false } : { success: true, data: ids }));
    Object.assign(window.electronAPI.emails, { fetchBodiesBatch });
    await get().fetchBodiesForVisibleEmails(['e1', 'e2', 'e3']);
    expect(fetchBodiesBatch.mock.calls).toEqual([[['e1'], 'other'], [['e2'], 'mine'], [['e3'], undefined]]);
    expect(get().loadingBodies.size).toBe(0);
  });

  // Breaks: the texts of a search result, or of the open conversation, of
  // another account are asked of the active one, which does not have them.
  it('finds the account of a row wherever it is listed', async () => {
    const { get } = await open({
      emails: [], threadEmails: [row('e4', { accountId: 'mine' })], searchResults: [row('e5', { accountId: 'other' }), row('e6', { accountId: 'other', rawBody: 'here' })],
      loadingBodies: new Set(), failedBodies: new Set(),
    });
    const fetchBodiesBatch = vi.fn(async (..._args: unknown[]) => { throw new Error('SENTINEL'); });
    Object.assign(window.electronAPI.emails, { fetchBodiesBatch });
    await get().fetchBodiesForVisibleEmails(['e4', 'e5', 'e6']);
    expect(fetchBodiesBatch.mock.calls).toEqual([[['e4'], 'mine'], [['e5'], 'other']]);
    expect(get().loadingBodies.size).toBe(0);
    expect(logged()).not.toContain('SENTINEL');
  });
});

/** Everything the code wrote to the log, as text. */
const logged = () => inspect([console.log, console.warn, console.error].flatMap((write) => vi.mocked(write).mock.calls), { depth: 6 });

describe('an action on one message that main does not do', () => {
  const answers = {
    refused: async (): Promise<Answer> => ({ success: false, error: 'SENTINEL refused' }),
    failed: async (): Promise<Answer> => { throw new Error('SENTINEL failed'); },
  };

  // Breaks: the star of a message stays on screen although the server never got
  // it; or what the server said about the mail is written to the log.
  it.each(['refused', 'failed'] as const)('puts its star back, wherever it is listed (%s)', async (how) => {
    const mail = () => row('e1', { accountId: 'other' });
    const { get, emails } = await open({
      emails: [mail()], threadEmails: [mail()], searchResults: [mail()],
      sectionData: { s: { emails: [mail()], threads: [], offset: 0, hasMore: false, total: 1, loading: false } },
    });
    emails.markStarred.mockImplementation(answers[how]);
    await get().markMessageStarred('e1', true);
    const tags = () => [get().emails, get().threadEmails, get().searchResults, get().sectionData.s.emails].map((list) => list[0].tags);
    expect(tags().every((of) => of?.includes('|starred|'))).toBe(true);
    await vi.waitFor(() => expect(tags()).toEqual(Array(4).fill('|INBOX|')));
    expect(emails.markStarred).toHaveBeenCalledExactlyOnceWith('e1', true, 'other');
    expect(logged()).not.toContain('SENTINEL');
  });

  // Breaks: a star or a snooze that fails ends in an unhandled error, or writes
  // what the server said about the mail to the log. Changed deliberately: a
  // snooze main refuses was only logged, now the user is told.
  it.each(['refused', 'failed'] as const)('says so without its words in the log (%s)', async (how) => {
    const { get, emails, told } = await open({ emails: [row('e1')] });
    emails.markStarred.mockImplementation(answers[how]);
    (window.electronAPI as unknown as Record<string, unknown>).snooze = { set: answers[how], remove: answers[how] };
    // One that is in no list any more goes straight to main.
    await get().markAsStarred('gone', true);
    await get().markMessageStarred('gone', true);
    await get().unsnoozeEmails(['e1']);
    await get().snoozeEmails(['e1'], 2_000_000_000);
    expect(emails.markStarred).toHaveBeenCalledTimes(2);
    expect(told.mock.calls.flat()).toEqual(how === 'refused' ? ['SENTINEL refused', 'SENTINEL refused']
      : ['Could not unsnooze the email. Try again.', 'Could not snooze the email. Try again.']);
    if (how === 'failed') expect(logged().match(/a snooze could not be changed/g)).toHaveLength(2);
    expect(logged()).not.toContain('SENTINEL');
  });
});
