import { afterEach, describe, expect, it, vi } from 'vitest';

// A single delete takes the row off the screen at once and asks main after the
// 5 s Undo window. What main answers must reach the user: before this, a
// refusal only reached console.warn, so a "Delete forever" main refused (a
// Trash conversation's message still filed in Inbox) vanished from the screen,
// stayed on the server and came back on the next reload with nothing said.
// Each test names the regression it guards.

vi.mock('../../../../../src/store/confirm-service', () => ({ requestConfirm: vi.fn(async () => true) }));

type Answer = { success: boolean; error?: string; movedToTrash?: boolean; gone?: boolean };

const folders = [
  { id: 'inbox', path: 'INBOX' },
  { id: 'trash', path: 'Trash', specialUse: '\\Trash' },
];

const loadSlice = async (seed: Record<string, any> = {}) => {
  vi.resetModules();
  const emailsApi = {
    delete: vi.fn(async (): Promise<Answer> => ({ success: true })),
    moveToTrash: vi.fn(async (): Promise<Answer> => ({ success: true })),
  };
  const alert = vi.fn();
  (globalThis as any).window = {
    electronAPI: { emails: emailsApi },
    alert,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  };
  const mod = await import('../../../../../src/store/slices/email-actions-slice');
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
    loadAllSections: vi.fn(async () => {}),
    selectEmail: vi.fn(),
  };
  return { get, actions: slice as any, emailsApi, alert, mod };
};

/** Two messages of one conversation shown in the Trash view; `s1` is still filed in Inbox. */
const sibling = { id: 's1', threadId: 't1', folderId: 'inbox', tags: '|INBOX|', date: 2 };
const trashed = { id: 'm1', threadId: 't1', folderId: 'trash', tags: '|Trash|', date: 1 };

/** Delete `id` the way the reader does, then let the Undo window run out. */
const deleteAndCommit = async (actions: any, id: string) => {
  vi.useFakeTimers();
  try {
    await actions.deleteEmail(id);
    await vi.advanceTimersByTimeAsync(5000);
  } finally {
    vi.useRealTimers();
  }
};

afterEach(() => { delete (globalThis as any).window; });

describe('single delete: main\'s answer reaches the user', () => {
  // Breaks: "Delete forever" on a Trash conversation's Inbox message (main moved
  // it to Trash) reads as deleted forever, then the message is back in Trash.
  it('says a "delete forever" main turned into a move to Trash, and keeps the row off the list', async () => {
    const { get, actions, emailsApi, alert, mod } = await loadSlice({
      emails: [sibling, trashed], threadEmails: [sibling], selectedEmailId: 's1',
    });
    emailsApi.delete.mockResolvedValueOnce({ success: true, movedToTrash: true });

    await deleteAndCommit(actions, 's1');

    expect(emailsApi.delete).toHaveBeenCalledExactlyOnceWith('s1', 'acct-1', true);
    expect(alert).toHaveBeenCalledExactlyOnceWith(mod.MOVED_TO_TRASH_INSTEAD_MESSAGE);
    expect(get().emails.map((e: any) => e.id)).toEqual(['m1']);
  });

  // Breaks: a refused delete leaves the row gone from the screen while it is
  // still in the mailbox, and nothing tells the user (only console.warn).
  it('puts a refused row back in the view it came from and shows main\'s sentence', async () => {
    const { get, actions, emailsApi, alert } = await loadSlice({
      emails: [sibling, trashed], threadEmails: [sibling, trashed], selectedEmailId: 's1',
    });
    emailsApi.delete.mockResolvedValueOnce({ success: false, error: 'This account is not ready to queue deletion. Try again.' });

    await deleteAndCommit(actions, 's1');

    expect(get().emails.map((e: any) => e.id)).toEqual(['s1', 'm1']);
    expect(get().loadThread).toHaveBeenCalledWith('t1'); // the open conversation gets its bubble back
    expect(alert).toHaveBeenCalledExactlyOnceWith('This account is not ready to queue deletion. Try again.');
  });

  // Breaks: a refused move to Trash (no "forever" asked) is just as silent.
  it('treats a refused move to Trash the same way', async () => {
    const { get, actions, emailsApi, alert } = await loadSlice({
      emails: [sibling], selectedFolderId: 'inbox', searchQuery: 'invoice', searchResults: [sibling],
    });
    emailsApi.moveToTrash.mockResolvedValueOnce({ success: false, error: 'Trash folder not found' });

    await deleteAndCommit(actions, 's1');

    expect(emailsApi.moveToTrash).toHaveBeenCalledExactlyOnceWith('s1', 'acct-1');
    expect(get().emails.map((e: any) => e.id)).toEqual(['s1']);
    expect(get().searchResults.map((e: any) => e.id)).toEqual(['s1']);
    expect(alert).toHaveBeenCalledExactlyOnceWith('Trash folder not found');
  });

  // Breaks: a row refused after the user moved on is inserted into whatever
  // view is showing now (an Inbox message appearing in Sent). The other view
  // was read from the database, which still holds the row.
  it('does not insert a refused row into a different view, but still says so', async () => {
    const { get, actions, emailsApi, alert } = await loadSlice({ emails: [sibling, trashed] });
    let answer!: (a: Answer) => void;
    emailsApi.delete.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));

    vi.useFakeTimers();
    try {
      await actions.deleteEmail('s1');
      await vi.advanceTimersByTimeAsync(5000);
      get().selectedFolderId = 'sent';
      get().emails = [{ id: 'x1', date: 3 }];
      answer({ success: false, error: 'The email could not be deleted.' });
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }

    expect(get().emails.map((e: any) => e.id)).toEqual(['x1']);
    expect(alert).toHaveBeenCalledExactlyOnceWith('The email could not be deleted.');
  });

  // Breaks: an email sync already removed comes back on screen as a ghost, or
  // the user gets an error for something that is in fact gone.
  it('leaves an email main no longer holds off the screen, without a message', async () => {
    const { get, actions, emailsApi, alert } = await loadSlice({ emails: [sibling, trashed] });
    emailsApi.delete.mockResolvedValueOnce({ success: false, error: 'Email not found', gone: true });

    await deleteAndCommit(actions, 's1');

    expect(get().emails.map((e: any) => e.id)).toEqual(['m1']);
    expect(alert).not.toHaveBeenCalled();
  });

  // Breaks: a rejected IPC (main restarting) throws out of the Undo timer and
  // the row is lost from the screen with no word to the user.
  it('restores the row with a fixed sentence when the request itself throws', async () => {
    const { get, actions, emailsApi, alert, mod } = await loadSlice({ emails: [sibling, trashed] });
    emailsApi.delete.mockRejectedValueOnce(new Error('ipc closed: sentinel-subject'));

    await deleteAndCommit(actions, 's1');

    expect(get().emails.map((e: any) => e.id)).toEqual(['s1', 'm1']);
    expect(alert).toHaveBeenCalledExactlyOnceWith(mod.SINGLE_DELETE_FAILED_MESSAGE);
  });

  // Breaks: a delete with no row on screen (it was not in the loaded list)
  // runs at once, and its refusal was the one path that only logged.
  it('shows a refusal for a delete that had no row on screen', async () => {
    const { actions, emailsApi, alert } = await loadSlice({ emails: [] });
    emailsApi.delete.mockResolvedValueOnce({ success: false, error: 'The email could not be deleted.' });

    await actions.deleteEmail('s1');

    expect(emailsApi.delete).toHaveBeenCalledExactlyOnceWith('s1', 'acct-1', true);
    expect(alert).toHaveBeenCalledExactlyOnceWith('The email could not be deleted.');
  });

  // Breaks: the shared put-back used by Undo stops restoring the row, the
  // search results or the sections, or leaves the Undo entry behind.
  it('Undo still puts the row back everywhere and drops its pending entry', async () => {
    const { get, actions, emailsApi } = await loadSlice({
      emails: [sibling, trashed], searchQuery: 'invoice', searchResults: [sibling], sectionData: { today: { emails: [sibling], threads: [], offset: 0, hasMore: false, total: 1, loading: false } },
      selectedFolderId: 'inbox',
    });
    vi.useFakeTimers();
    try {
      await actions.deleteEmail('s1');
      expect(get().emails.map((e: any) => e.id)).toEqual(['m1']);
      actions.undoDelete('s1');
      await vi.advanceTimersByTimeAsync(5000);
    } finally {
      vi.useRealTimers();
    }

    expect(get().emails.map((e: any) => e.id)).toEqual(['s1', 'm1']);
    expect(get().searchResults.map((e: any) => e.id)).toEqual(['s1']);
    expect(get().pendingDeletes).toEqual([]);
    expect(get().loadAllSections).toHaveBeenCalledWith('INBOX');
    expect(get().selectEmail).toHaveBeenCalledWith('s1');
    expect(emailsApi.moveToTrash).not.toHaveBeenCalled(); // undone: main is never asked
  });
});
