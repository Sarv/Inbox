import { afterEach, describe, expect, it, vi } from 'vitest';

import { toldInNotices } from '../../../../helpers/action-notices';

// A single delete takes the row off the screen and asks main in the same
// moment; main writes the change to its durable queue, held for the Undo time.
// The window used to wait those 5 s itself, so closing the app in between lost
// the delete. What main answers must reach the user: a refusal once only
// reached console.warn, and the row came back on the next reload with nothing
// said. Each test names the regression it guards.

const confirm = vi.hoisted(() => vi.fn(async (_options: { message: string }) => true));
vi.mock('../../../../../src/store/confirm-service', () => ({ requestConfirm: confirm }));

type Answer = { success: boolean; error?: string; movedToTrash?: boolean; gone?: boolean; undoId?: string };

const folders = [
  { id: 'inbox', path: 'INBOX' },
  { id: 'trash', path: 'Trash', specialUse: '\\Trash' },
];

const loadSlice = async (seed: Record<string, any> = {}) => {
  vi.resetModules();
  const emailsApi = {
    delete: vi.fn(async (): Promise<Answer> => ({ success: true, undoId: 'undo-1' })),
    moveToTrash: vi.fn(async (): Promise<Answer> => ({ success: true, undoId: 'undo-1' })),
    undoDelete: vi.fn(async (): Promise<Answer> => ({ success: true })),
  };
  (globalThis as any).window = {
    electronAPI: { emails: emailsApi },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  };
  const mod = await import('../../../../../src/store/slices/email-actions-slice');
  const { buildThreads } = await import('../../../../../src/utils/thread-utils');
  let state: any = {};
  const set = (patch: any) => { state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }; };
  const get = () => state;
  const slice = mod.createEmailActionsSlice(set, get, {} as any);
  state = {
    emails: [], searchResults: [], threadEmails: [], sectionData: {},
    selectedEmailId: null, highlightedEmailId: null, manuallyMarkedUnreadId: null,
    folders, selectedFolderId: 'trash', searchQuery: '', activeAccountId: 'acct-1',
    emailsPage: 0, searchPage: 0,
    ...slice,
    ...seed,
    _accountIdFor: () => 'acct-1',
    loadFolders: vi.fn(),
    refreshCategoryCounts: vi.fn(),
    goToEmailPage: vi.fn(),
    loadThread: vi.fn(async () => {}),
    refreshInboxView: vi.fn(async () => {}),
    _reloadCurrentView: vi.fn(async () => {}),
    selectEmail: vi.fn(),
    getNavigationThreads: () => buildThreads(state.emails),
  };
  return { get, actions: slice as any, emailsApi, told: await toldInNotices(), mod };
};

/** Two messages of one conversation shown in the Trash view; `s1` is still filed in Inbox. */
const sibling = { id: 's1', threadId: 't1', folderId: 'inbox', tags: '|INBOX|', date: 2 };
const trashed = { id: 'm1', threadId: 't1', folderId: 'trash', tags: '|Trash|', date: 1 };

afterEach(() => {
  vi.useRealTimers();
  confirm.mockClear();
  delete (globalThis as any).window;
});

describe('single delete: main\'s answer reaches the user', () => {
  // Breaks: "Delete forever" on a message this window still shows in Trash while
  // main has it in Inbox (someone restored it elsewhere) reads as deleted
  // forever, then the message is back in Trash.
  it('says a "delete forever" main turned into a move to Trash, and keeps the row off the list', async () => {
    const { get, actions, emailsApi, told, mod } = await loadSlice({
      emails: [sibling, trashed], threadEmails: [trashed], selectedEmailId: 'm1',
    });
    emailsApi.delete.mockResolvedValueOnce({ success: true, movedToTrash: true, undoId: 'undo-1' });

    await actions.deleteEmail('m1');

    expect(emailsApi.delete).toHaveBeenCalledExactlyOnceWith('m1', 'acct-1', true);
    expect(told).toHaveBeenCalledExactlyOnceWith(mod.MOVED_TO_TRASH_INSTEAD_MESSAGE);
    expect(get().emails.map((e: any) => e.id)).toEqual(['s1']);
  });

  // Breaks: a refused delete leaves the row gone from the screen while it is
  // still in the mailbox, and nothing tells the user (only console.warn).
  it('puts a refused row back in the view it came from and shows main\'s sentence', async () => {
    const { get, actions, emailsApi, told } = await loadSlice({
      emails: [sibling, trashed], threadEmails: [sibling, trashed], selectedEmailId: 's1',
    });
    emailsApi.delete.mockResolvedValueOnce({ success: false, error: 'This account is not ready to queue deletion. Try again.' });

    await actions.deleteEmail('m1');

    expect(get().emails.map((e: any) => e.id)).toEqual(['s1', 'm1']);
    // The open conversation gets its bubble back, without the spinner: that takes a reply
    // being written off the page, and it comes back as an empty box.
    expect(get().loadThread).toHaveBeenCalledWith('t1', { quiet: true });
    expect(told).toHaveBeenCalledExactlyOnceWith('This account is not ready to queue deletion. Try again.');
  });

  // Breaks: the number above the list stays at 60 with 59 conversations left, or
  // counts the messages of a conversation that is still in the list.
  it.each<[string, Answer, any[], number, number]>([
    ['a conversation', { success: true }, [trashed, { id: 'x1', threadId: 't2', date: 3 }], 59, 59],
    ['a conversation main refused to delete', { success: false, error: 'Not now.' }, [trashed, { id: 'x1', threadId: 't2', date: 3 }], 59, 60],
    ['one message of a conversation', { success: true }, [sibling, trashed], 60, 60],
  ])('counts the list again after deleting %s', async (_what, answer, emails, atOnce, atLast) => {
    const { get, actions, emailsApi } = await loadSlice({ emails, searchResults: emails, searchQuery: 'invoice', emailsTotal: 60, searchTotal: 60 });
    let say!: (a: Answer) => void;
    emailsApi.delete.mockReturnValueOnce(new Promise((resolve) => { say = resolve; }));
    const deleting = actions.deleteEmail('m1');
    await vi.waitFor(() => expect(emailsApi.delete).toHaveBeenCalled());
    expect([get().emailsTotal, get().searchTotal]).toEqual([atOnce, atOnce]);
    say(answer);
    await deleting;
    expect([get().emailsTotal, get().searchTotal]).toEqual([atLast, atLast]);
  });

  // Breaks: a refused move to Trash (no "forever" asked) is just as silent.
  it('treats a refused move to Trash the same way', async () => {
    const { get, actions, emailsApi, told } = await loadSlice({
      emails: [sibling], selectedFolderId: 'inbox', searchQuery: 'invoice', searchResults: [sibling],
    });
    emailsApi.moveToTrash.mockResolvedValueOnce({ success: false, error: 'Trash folder not found' });

    await actions.deleteEmail('s1');

    expect(emailsApi.moveToTrash).toHaveBeenCalledExactlyOnceWith('s1', 'acct-1');
    expect(get().emails.map((e: any) => e.id)).toEqual(['s1']);
    expect(get().searchResults.map((e: any) => e.id)).toEqual(['s1']);
    expect(told).toHaveBeenCalledExactlyOnceWith('Trash folder not found');
  });

  // Breaks: a row refused after the user moved on is inserted into whatever
  // view is showing now (an Inbox message appearing in Sent). The other view
  // was read from the database, which still holds the row.
  it('does not insert a refused row into a different view, but still says so', async () => {
    const { get, actions, emailsApi, told } = await loadSlice({ emails: [sibling, trashed] });
    let answer!: (a: Answer) => void;
    emailsApi.delete.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));

    const deleting = actions.deleteEmail('m1');
    await vi.waitFor(() => expect(emailsApi.delete).toHaveBeenCalled());
    get().selectedFolderId = 'sent';
    get().emails = [{ id: 'x1', date: 3 }];
    answer({ success: false, error: 'The email could not be deleted.' });
    await deleting;

    expect(get().emails.map((e: any) => e.id)).toEqual(['x1']);
    expect(told).toHaveBeenCalledExactlyOnceWith('The email could not be deleted.');
  });

  // Breaks: an email sync already removed comes back on screen as a ghost, or
  // the user gets an error for something that is in fact gone.
  it('leaves an email main no longer holds off the screen, without a message', async () => {
    const { get, actions, emailsApi, told } = await loadSlice({ emails: [sibling, trashed] });
    emailsApi.delete.mockResolvedValueOnce({ success: false, error: 'Email not found', gone: true });

    await actions.deleteEmail('m1');

    expect(get().emails.map((e: any) => e.id)).toEqual(['s1']);
    expect(told).not.toHaveBeenCalled();
  });

  // Breaks: a rejected IPC (main restarting) throws out of the delete and the
  // row is lost from the screen with no word to the user.
  it('restores the row with a fixed sentence when the request itself throws', async () => {
    const { get, actions, emailsApi, told, mod } = await loadSlice({ emails: [sibling, trashed] });
    emailsApi.delete.mockRejectedValueOnce(new Error('ipc closed: sentinel-subject'));

    await actions.deleteEmail('m1');

    expect(get().emails.map((e: any) => e.id)).toEqual(['s1', 'm1']);
    expect(told).toHaveBeenCalledExactlyOnceWith(mod.SINGLE_DELETE_FAILED_MESSAGE);
  });

  // Breaks: a delete with no row on screen (it was not in the loaded list)
  // runs at once, and its refusal was the one path that only logged.
  it('shows a refusal for a delete that had no row on screen', async () => {
    const { actions, emailsApi, told } = await loadSlice({ emails: [] });
    emailsApi.delete.mockResolvedValueOnce({ success: false, error: 'The email could not be deleted.' });

    await actions.deleteEmail('m1');

    expect(emailsApi.delete).toHaveBeenCalledExactlyOnceWith('m1', 'acct-1', true);
    expect(told).toHaveBeenCalledExactlyOnceWith('The email could not be deleted.');
  });

  // Breaks: the last row of a category page is deleted and the page stays empty
  // with no pager, although more mail is waiting on it.
  it('refills and clamps an open category page', async () => {
    const { get, actions } = await loadSlice({
      emails: [sibling], selectedFolderId: 'inbox', viewingAICategory: 'promotions', emailsPage: 1, emailsTotal: 26,
    });
    get().goToEmailPage.mockImplementation(async (page: number) => {
      expect(get().emailsTotal).toBe(0); // the category query must recount
      if (page === 0) Object.assign(get(), { emails: [{ id: 'next-promotion' }], emailsPage: 0 });
    });

    await actions.deleteEmail('s1');

    expect(get().goToEmailPage.mock.calls).toEqual([[1], [0]]);
    expect(get().emails.map((e: any) => e.id)).toEqual(['next-promotion']);
  });
});

describe('single delete: main is asked at once', () => {
  // THE regression: the delete waited for a timer in the window. Close the app
  // within 5 s and the mail was still there at the next start.
  it('asks main at the click, and the end of the Undo time asks nothing more', async () => {
    vi.useFakeTimers();
    const { get, actions, emailsApi } = await loadSlice({ emails: [sibling], selectedFolderId: 'inbox' });

    await actions.deleteEmail('s1');
    expect(emailsApi.moveToTrash).toHaveBeenCalledExactlyOnceWith('s1', 'acct-1');
    expect(get().pendingDeletes.map((p: any) => p.emailId)).toEqual(['s1']); // Undo is on offer

    await vi.advanceTimersByTimeAsync(4999);
    expect(get().pendingDeletes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(get().pendingDeletes).toEqual([]);
    expect(emailsApi.moveToTrash).toHaveBeenCalledTimes(1);
    expect(emailsApi.undoDelete).not.toHaveBeenCalled();
  });

  // Breaks: the account is asked for after the row has left the screen, so a
  // delete in "All Inboxes" goes to whichever account is active.
  it('names the message\'s own account, read before the row is gone', async () => {
    const { get, actions, emailsApi, mod } = await loadSlice({
      emails: [{ ...sibling, accountId: 'acct-2' }], selectedFolderId: null, selectedVirtualFolder: 'virtual-unified',
    });
    get()._accountIdFor = mod.createEmailActionsSlice(() => {}, get, {} as any)._accountIdFor;

    await actions.deleteEmail('s1');
    expect(emailsApi.moveToTrash).toHaveBeenCalledExactlyOnceWith('s1', 'acct-2');
  });

  // Breaks: a held-down Delete key asks main twice, and the second answer
  // ("already in Trash") reads as a failure of the first.
  it('ignores a second press for the same message', async () => {
    const { actions, emailsApi } = await loadSlice({ emails: [sibling], selectedFolderId: 'inbox' });
    await actions.deleteEmail('s1');
    await actions.deleteEmail('s1');
    expect(emailsApi.moveToTrash).toHaveBeenCalledTimes(1);
  });

  // Breaks: main could delete a message at once (it is on no server), so there
  // is nothing to take back, yet the window offers Undo and then fails it.
  it('offers no Undo when main answered without one', async () => {
    const { get, actions, emailsApi } = await loadSlice({ emails: [trashed] });
    emailsApi.delete.mockResolvedValueOnce({ success: true });
    await actions.deleteEmail('m1');
    expect(get().pendingDeletes).toEqual([]);
  });

  // Breaks: "Permanently delete 1 message?" is asked about a message that only
  // goes to Trash (a conversation in the Trash view with a message in Inbox).
  it('asks "delete forever" only for a message that is in Trash itself', async () => {
    const { actions, emailsApi } = await loadSlice({ emails: [trashed], threadEmails: [sibling, trashed] });
    await actions.deleteEmail('s1');
    expect(confirm).not.toHaveBeenCalled();
    expect(emailsApi.moveToTrash).toHaveBeenCalledExactlyOnceWith('s1', 'acct-1');
    await actions.deleteEmail('m1');
    expect(confirm).toHaveBeenCalledOnce();
    expect(emailsApi.delete).toHaveBeenCalledExactlyOnceWith('m1', 'acct-1', true);
  });

  // Breaks: "Cancel" in the question deletes the mail anyway.
  it('does nothing when "delete forever" is declined', async () => {
    confirm.mockResolvedValueOnce(false);
    const { get, actions, emailsApi } = await loadSlice({ emails: [trashed] });
    await actions.deleteEmail('m1');
    expect(emailsApi.delete).not.toHaveBeenCalled();
    expect(get().emails).toHaveLength(1);
  });
});

describe('Undo of a single delete', () => {
  // Breaks: the shared put-back used by Undo stops restoring the row, the
  // search results or the sections, or leaves the Undo entry behind.
  it('asks main to take the change back, then puts the row back everywhere', async () => {
    const { get, actions, emailsApi, told } = await loadSlice({
      emails: [sibling, trashed], searchQuery: 'invoice', searchResults: [sibling], sectionData: { today: { emails: [sibling], threads: [], offset: 0, hasMore: false, total: 1, loading: false } },
      selectedFolderId: 'inbox', emailsTotal: 12, searchTotal: 3,
    });
    await actions.deleteEmail('s1');
    expect(get().emails.map((e: any) => e.id)).toEqual(['m1']);
    expect(get().searchTotal).toBe(2);
    await actions.undoDelete('s1');

    expect(emailsApi.undoDelete).toHaveBeenCalledExactlyOnceWith('undo-1');
    expect(get().emails.map((e: any) => e.id)).toEqual(['s1', 'm1']);
    expect(get().searchResults.map((e: any) => e.id)).toEqual(['s1']);
    expect(get().pendingDeletes).toEqual([]);
    expect([get().emailsTotal, get().searchTotal]).toEqual([12, 3]);
    expect(get().refreshInboxView).toHaveBeenCalled();
    // THE regression (5-15): deleted from the list, it was opened by Undo, and
    // so marked as read on the server.
    expect(get().selectEmail).not.toHaveBeenCalled();
    expect(get().highlightedEmailId).toBe('s1');
    expect(told).not.toHaveBeenCalled();
  });

  // Breaks: Undo closes what the user was reading, or takes them somewhere else.
  it.each([
    ['opens it again when the reader had it open', 's1', ['s1']],
    ['leaves another open email alone', 'm1', []],
  ])('%s', async (_name, selectedEmailId, opened) => {
    const { get, actions } = await loadSlice({ emails: [sibling, { ...trashed, threadId: 't2' }], selectedEmailId, selectedFolderId: 'inbox' });
    await actions.deleteEmail('s1');
    await actions.undoDelete('s1');
    expect(get().selectEmail.mock.calls.flat()).toEqual(opened);
    expect(get().highlightedEmailId).not.toBe('s1');
  });

  // Breaks: Undo reads as done while main could not take the change back: the
  // row sits in the list and vanishes at the next reload.
  it('says so and leaves the row off the list when main could not undo it', async () => {
    const { get, actions, emailsApi, told, mod } = await loadSlice({ emails: [sibling, trashed], selectedFolderId: 'inbox' });
    emailsApi.undoDelete.mockResolvedValueOnce({ success: false, error: 'It is too late to undo this.' });
    await actions.deleteEmail('s1');
    await actions.undoDelete();
    expect(get().emails.map((e: any) => e.id)).toEqual(['m1']);
    expect(told).toHaveBeenLastCalledWith('It is too late to undo this.');

    emailsApi.undoDelete.mockRejectedValueOnce(new Error('ipc closed: sentinel-subject'));
    get().emails = [sibling, trashed];
    await actions.deleteEmail('s1');
    await actions.undoDelete();
    expect(told).toHaveBeenLastCalledWith(mod.UNDO_DELETE_FAILED_MESSAGE);
  });

  // Breaks: Undo pressed before main has answered (a busy app) is lost, and the
  // mail is deleted although the user took it back.
  it('waits for main\'s answer when Undo comes first', async () => {
    const { get, actions, emailsApi, told } = await loadSlice({ emails: [sibling], selectedFolderId: 'inbox' });
    let answer!: (a: Answer) => void;
    emailsApi.moveToTrash.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const deleting = actions.deleteEmail('s1');
    await vi.waitFor(() => expect(get().pendingDeletes).toHaveLength(1));
    const undoing = actions.undoDelete('s1');
    expect(emailsApi.undoDelete).not.toHaveBeenCalled();
    answer({ success: true, undoId: 'undo-7' });
    await Promise.all([deleting, undoing]);

    expect(emailsApi.undoDelete).toHaveBeenCalledExactlyOnceWith('undo-7');
    expect(get().emails.map((e: any) => e.id)).toEqual(['s1']);
    expect(told).not.toHaveBeenCalled();
  });

  // Breaks: a delete main refused, already undone by the user, still raises an
  // error, or the row is lost.
  it('only brings the row back when main had refused the delete', async () => {
    const { get, actions, emailsApi, told } = await loadSlice({ emails: [sibling], selectedFolderId: 'inbox' });
    let answer!: (a: Answer) => void;
    emailsApi.moveToTrash.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const deleting = actions.deleteEmail('s1');
    await vi.waitFor(() => expect(get().pendingDeletes).toHaveLength(1));
    const undoing = actions.undoDelete('s1');
    answer({ success: false, error: 'Trash folder not found' });
    await Promise.all([deleting, undoing]);
    expect(emailsApi.undoDelete).not.toHaveBeenCalled();
    expect(get().emails.map((e: any) => e.id)).toEqual(['s1']);
    expect(told).not.toHaveBeenCalled();
  });

  // Breaks: a message deleted out of an open conversation (a Sent reply) is
  // "restored" into the Inbox list, where it never was.
  it('returns one message of a conversation to the conversation, not to the list', async () => {
    const reply = { id: 'r1', threadId: 't1', folderId: 'sent', tags: '|Sent|', date: 5 };
    const { get, actions } = await loadSlice({ emails: [sibling], threadEmails: [sibling, reply], selectedEmailId: 's1', selectedFolderId: 'inbox' });
    await actions.deleteEmail('r1');
    expect(get().threadEmails.map((e: any) => e.id)).toEqual(['s1']);
    await actions.undoDelete('r1');
    expect(get().emails.map((e: any) => e.id)).toEqual(['s1']);
    expect(get().loadThread).toHaveBeenCalledWith('t1', { quiet: true });
    expect(get().selectEmail).not.toHaveBeenCalled();
  });

  // Breaks: an archived message found by a search of all mail stands in the Inbox list
  // after Undo (or a refusal), once the search is cleared.
  it.each(['undone', 'refused'])('puts a search result back into the results only (%s)', async (how) => {
    const filed = { id: 'f1', threadId: 't9', folderId: 'archive', tags: '|Archive|', date: 9 };
    const { get, actions, emailsApi } = await loadSlice({
      emails: [sibling], selectedFolderId: 'inbox', searchQuery: 'budget', searchResults: [filed], searchRangeChoice: { view: 'v', range: 'all' },
    });
    if (how === 'refused') emailsApi.moveToTrash.mockResolvedValueOnce({ success: false, error: 'No.' });
    await actions.deleteEmail('f1');
    if (how === 'undone') await actions.undoDelete('f1');
    expect(get().searchResults.map((e: any) => e.id)).toEqual(['f1']);
    expect(get().emails.map((e: any) => e.id)).toEqual(['s1']);
  });

  // Breaks: a message of the Inbox behind a search, deleted in the reader, stands among
  // the results after Undo, although it matches nothing that was searched.
  it('keeps the results as they are when the message was only in the Inbox behind them', async () => {
    const found = { id: 'f1', threadId: 't9', folderId: 'inbox', tags: '|INBOX|', date: 9 };
    const { get, actions } = await loadSlice({
      emails: [], selectedFolderId: 'inbox', searchQuery: 'budget', searchResults: [found], sectionData: { everything: { emails: [sibling] } },
    });
    await actions.deleteEmail('s1');
    get().refreshInboxView.mockClear();
    await actions.undoDelete('s1');
    expect(get().searchResults.map((e: any) => e.id)).toEqual(['f1']);
    expect(get().refreshInboxView).toHaveBeenCalled(); // the Inbox behind them is read again
  });

  // Breaks: the same words searched in another place meanwhile: the message appears
  // among results it does not belong to.
  it.each([
    ['the other choice beside the search box', { searchRangeChoice: { view: 'v', range: 'folder' } }],
    ['another folder', { searchFolderId: 'sent' }],
  ])('does not put the row into the results of %s', async (_name, changed) => {
    const { get, actions } = await loadSlice({
      emails: [], selectedFolderId: 'inbox', searchQuery: 'budget', searchResults: [sibling], searchFolderId: 'inbox', searchRangeChoice: { view: 'v', range: 'all' },
    });
    await actions.deleteEmail('s1');
    Object.assign(get(), changed, { searchResults: [] });
    await actions.undoDelete('s1');
    expect(get().searchResults).toEqual([]);
    expect(get()._reloadCurrentView).toHaveBeenCalledOnce(); // read again, in case it belongs there
  });

  // Breaks: Undo after changing folder puts an Inbox message into Sent.
  it('does not put the row into a different view', async () => {
    const { get, actions } = await loadSlice({ emails: [sibling], selectedFolderId: 'inbox' });
    await actions.deleteEmail('s1');
    Object.assign(get(), { selectedFolderId: 'sent', emails: [{ id: 'x1', date: 3 }] });
    await actions.undoDelete('s1');
    expect(get().emails.map((e: any) => e.id)).toEqual(['x1']);
    expect(get()._reloadCurrentView).toHaveBeenCalled();
    await actions.undoDelete('s1'); // nothing on offer any more: a no-op
    expect(get()._reloadCurrentView).toHaveBeenCalledTimes(1);
  });
});
