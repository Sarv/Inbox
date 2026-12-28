// @vitest-environment happy-dom
import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { foldersOfAccount } from '../../../../src/store/account-folders';
import { useConfirmStore } from '../../../../src/store/confirm-service';
import { currentScope, fileConversations, keyScope, openScope, removeConversations, rowScope, scopeIds, tickedScope } from '../../../../src/store/conversation-actions';
import { useEmailStore } from '../../../../src/store/email-store';
import { setAllTicks, setOnScreen, tickedConversations, tickOnly, useSelectionStore } from '../../../../src/store/selection-store';
import { buildThreads } from '../../../../src/utils/thread-utils';
import { toldInNotices } from '../../../helpers/action-notices';
import { createMailWindow, mail, MAILBOX_FOLDERS } from '../../../helpers/mail-window';

/**
 * Actions in the lists that show the mail of every folder (All Email, Starred, a
 * search of all mail), and on mail of another account.
 *
 * What breaks if this file goes red: Delete on a deleted mail takes the live
 * mail of its conversation; or a mail that is still in the list is gone from it.
 */
const fresh = { ...useEmailStore.getState() };
const S = () => useEmailStore.getState();
let told: Awaited<ReturnType<typeof toldInNotices>>;
let box: ReturnType<typeof createMailWindow>;
const settled = async () => { for (let i = 0; i < 12; i++) await new Promise((done) => { setTimeout(done, 0); }); };

/** The folders of the other account: a German server that says what they are, and nothing in their names does. */
const OTHER_FOLDERS = [
  { id: 'o-inbox', path: 'INBOX', name: 'INBOX' }, { id: 'o-trash', path: 'Papierkorb', name: 'Papierkorb', specialUse: '\\Trash' },
  { id: 'o-spam', path: 'Werbung', name: 'Werbung', specialUse: '\\Junk' }, { id: 'o-sent', path: 'Gesendet', name: 'Gesendet', specialUse: '\\Sent' },
];
const seed = async (messages: ReturnType<typeof mail>[], view: Record<string, unknown> = {}, otherFolders: unknown = { success: true, data: OTHER_FOLDERS }) => {
  box = createMailWindow(messages);
  box.folders.list.mockImplementation((async (id?: string) => (id ? otherFolders : { success: true, data: MAILBOX_FOLDERS })) as never);
  useEmailStore.setState({ ...fresh, accounts: [] as never, activeAccountId: 'account-a' }, true);
  useEmailStore.setState({ accounts: [{ id: 'account-a' }, { id: 'account-b' }] as never });
  useEmailStore.setState({
    folders: MAILBOX_FOLDERS as never, inboxType: 'default', selectedFolderId: null, selectedVirtualFolder: 'virtual-all', emails: [], ...view,
  } as never);
  await settled();
};
/** Open All Email over the mailbox, its rows on screen. */
const allEmail = async (messages: ReturnType<typeof mail>[]) => {
  await seed(messages);
  await S().refreshInboxView();
  setOnScreen(buildThreads(S().emails));
};
const listed = () => S().emails.map((email) => email.id).sort();
const tick = (...ids: string[]) => tickOnly(buildThreads(S().emails).filter((thread) => ids.includes(thread.threadId)).map((thread) => thread.threadId));

beforeEach(async () => {
  localStorage.clear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  useSelectionStore.setState({ ticked: new Set(), tickedIn: '', onScreen: null, leftovers: new Set(), leftoversIn: '' });
  useConfirmStore.setState({ current: null });
  told = await toldInNotices();
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('mail of another account', () => {
  const B = { accountId: 'account-b' } as never;
  const conversation = () => [
    mail('live', 'T', '|INBOX|read|', B), mail('reply', 'T', '|Gesendet|read|', B), mail('binned', 'T', '|Papierkorb|read|', B),
  ];
  /** `in:trash` over All Inboxes: main names no folder, each account has its own. */
  const search = (rows: ReturnType<typeof mail>[]) => ({
    selectedVirtualFolder: 'virtual-unified', searchQuery: 'in:trash dust', searchResults: rows, searchRange: { kind: 'folder', folder: { path: 'Trash', name: 'Trash' } },
  });

  // THE regression (LT-017): d on a deleted mail of the other account moved the live mail of its
  // conversation to Trash, and asked nothing. Judged by the active account's names, nothing was in Trash.
  it('asks before it deletes a deleted mail for good, and takes only that one', async () => {
    const rows = conversation();
    await seed(rows, search([rows[2]]));
    // Open, as the reader has it: the conversation's rows do not say whose they are.
    useEmailStore.setState({ selectedEmailId: 'binned', threadAccountId: 'account-b', viewAccountId: 'account-b', threadEmails: rows.map(({ accountId: _, ...row }: any) => row) as never });
    expect(removeConversations('delete', currentScope()!)).toBe(true);
    await settled();
    expect(useConfirmStore.getState().current?.message).toBe("Permanently delete 1 message? This can't be undone.");
    for (const call of [box.emails.bulkAction, box.emails.moveToTrash, box.emails.delete]) expect(call).not.toHaveBeenCalled();
    useConfirmStore.getState().resolve(true);
    await settled();
    expect(box.where()).toEqual({ live: 'INBOX', reply: undefined });
    expect(box.emails.bulkAction.mock.calls.map(([ids, action, account, permanent]) => [ids, action, account, permanent])).toEqual([[['binned'], 'delete', 'account-b', true]]);
  });

  // THE regression: ticked, or under the pointer, that mail was not mail in Trash at all: Delete said it
  // was in Trash already, Restore had nothing to do, and Archive took the live mail of its conversation.
  it('takes the deleted mail of a row, whose account ever it is', async () => {
    const rows = [...conversation(), mail('own', 'O', '|Trash|read|', { accountId: 'account-a' } as never), mail('own-live', 'O', '|INBOX|read|', { accountId: 'account-a' } as never)];
    await seed(rows, search(rows));
    setOnScreen(buildThreads(S().searchResults));
    setAllTicks();
    for (const action of ['restore', 'delete', 'archive', 'read', 'move'] as const) expect([action, scopeIds(action, tickedScope()!).sort()]).toEqual([action, ['binned', 'own']]);
    removeConversations('delete', tickedScope()!);
    await settled();
    expect(useConfirmStore.getState().current?.message).toMatch(/Permanently delete 2 messages/);
    useConfirmStore.getState().resolve(true);
    await settled();
    expect(box.emails.bulkAction.mock.calls.map(([ids, action, account, permanent]) => [ids, action, account, permanent]).sort())
      .toEqual([[['binned'], 'delete', 'account-b', true], [['own'], 'delete', 'account-a', true]]);
    expect(told).not.toHaveBeenCalled();
  });

  // Breaks: a delete of whole rows found in Trash (the list hands over every message) takes the live ones along.
  it('takes only what is in Trash of the rows it is given', async () => {
    const rows = conversation();
    await seed(rows, search(rows));
    void S().bulkRemoveEmails(['live', 'binned'], 'delete');
    await settled();
    useConfirmStore.getState().resolve(true);
    await settled();
    expect(box.emails.bulkAction.mock.calls.map(([ids]) => ids)).toEqual([['binned']]);
  });

  // Breaks: a spam mail names a message of a real conversation, and Delete on its row in `in:spam` takes that one too.
  it('takes the mail in Spam alone, by the name its server has for it', async () => {
    const rows = [mail('live', 'T', '|INBOX|read|', B), mail('junk', 'T', '|Werbung|read|', B)];
    await seed(rows, { ...search(rows), searchQuery: 'in:spam', searchRange: { kind: 'folder', folder: { path: 'Spam', name: 'Spam', specialUse: '\\Junk' } } });
    const row = rowScope(buildThreads(rows)[0]);
    for (const action of ['delete', 'notspam', 'move'] as const) expect([action, scopeIds(action, row)]).toEqual([action, ['junk']]);
  });

  // Breaks: "Delete" on the open live mail of such a conversation asks about, or takes, the deleted one, or
  // answers that it is not in Trash any more. In a search of every Trash, and with one Trash folder open.
  it.each([['every Trash is searched', {}], ['one is open', { selectedVirtualFolder: null, selectedFolderId: 'o-trash', searchQuery: '', searchRange: null, folders: OTHER_FOLDERS, activeAccountId: 'account-b' }]])('takes the live mail when that is what is open (%s)', async (_where, view) => {
    const rows = conversation();
    await seed(rows, { ...search(rows), ...view });
    useEmailStore.setState({ selectedEmailId: 'live', threadAccountId: 'account-b', threadEmails: rows });
    removeConversations('delete', openScope()!);
    await settled();
    expect(useConfirmStore.getState().current).toBeNull();
    expect(box.emails.bulkAction.mock.calls[0].slice(0, 2)).toEqual([['live', 'reply'], 'delete']);
  });

  // Breaks: Archive takes the user's own reply out of the other account's "Gesendet".
  it('knows its Sent, Spam and Trash by its own folder list', async () => {
    const rows = [...conversation(), mail('junk', 'T', '|Werbung|read|', B)];
    await seed(rows, { selectedVirtualFolder: 'virtual-unified', searchQuery: 'dust', searchResults: rows, searchRange: { kind: 'mailbox' } });
    removeConversations('archive', rowScope(buildThreads(rows)[0]));
    await settled();
    expect(box.emails.bulkAction.mock.calls[0][0]).toEqual(['live']);
  });

  // Breaks: a folder list that cannot be read (its mailbox is still opening) makes mail of that account
  // follow the ACTIVE account's folder names; or the failure writes an address to the log.
  it('falls back to the usual names while its folders cannot be read, and keeps a list it has', async () => {
    const logs = captureLogs({ setLogSink, getLogLevel, setLogLevel });
    try {
      await seed([], {});
      expect(foldersOfAccount(S(), 'account-b')).toEqual(OTHER_FOLDERS);
      expect(foldersOfAccount(S(), null)).toBe(S().folders);
      expect(foldersOfAccount(S(), 'account-a')).toBe(S().folders);
      box.folders.list.mockRejectedValue(new Error('sentinel@example.test'));
      S().selectFolder('f-Clients');
      useEmailStore.setState({ selectedVirtualFolder: 'virtual-unified' });
      await settled();
      expect(foldersOfAccount(S(), 'account-b')).toEqual(OTHER_FOLDERS);
      box.folders.list.mockResolvedValue({ success: false } as never);
      useEmailStore.setState({ accounts: [{ id: 'account-a' }, { id: 'account-b' }, { id: 'account-c' }] as never });
      await settled();
      expect(foldersOfAccount(S(), 'account-c')).toEqual([]);
      expect(logs.containing('sentinel')).toEqual([]);
    } finally { logs.stop(); }
  });

  // Breaks: a cited mail of an account that is left out of All Inboxes is judged by the wrong folders.
  it('reads the folders of the account whose mail is open', async () => {
    await seed([]);
    useEmailStore.setState({ accounts: [{ id: 'account-a' }, { id: 'account-d', includeInUnified: false }] as never });
    await settled();
    expect(foldersOfAccount(S(), 'account-d')).toEqual([]);
    useEmailStore.setState({ threadAccountId: 'account-d' });
    await settled();
    expect(foldersOfAccount(S(), 'account-d')).toEqual(OTHER_FOLDERS);
  });
});

describe('a list that shows the mail of every folder', () => {
  const rows = () => [
    mail('a', 'A', '|INBOX|read|'), mail('b', 'B', '|INBOX|read|'), mail('filed', 'F', '|Clients|read|'), mail('done', 'D', '|Archive|read|'), mail('own', 'O', '|Sent|read|'),
  ];

  // THE regression (LT-073): after a bulk archive in All Email the rows were gone and the total was
  // lower, until the view was opened again: "removed" rows were taken off the page that had them.
  it('keeps mail that was archived, with its total', async () => {
    await allEmail(rows());
    expect(S().emailsTotal).toBe(5);
    tick('A', 'B');
    const shown: number[] = [];
    const stop = useEmailStore.subscribe((state) => { shown.push(state.emails.length); });
    removeConversations('archive', tickedScope()!);
    await settled();
    stop();
    expect(box.where()).toMatchObject({ a: 'Archive', b: 'Archive' });
    expect(listed()).toEqual(['a', 'b', 'done', 'filed', 'own']);
    // Not for a moment either.
    expect(Math.min(...shown)).toBe(5);
    expect(S().emailsTotal).toBe(5);
    expect(S().emails.find((email) => email.id === 'a')?.tags).toContain('|Archive|');
    // The ticks have done their work, and the user is told, as nothing else on screen says so.
    expect(tickedConversations()).toEqual([]);
    expect(told).toHaveBeenCalledExactlyOnceWith('Archived. They stay in this list, which shows mail of every folder.');
  });

  // Breaks: the same row by row, in Starred, or for mail moved to a folder; or Trash and Spam stop taking the row off.
  it('keeps a row that is moved, and lets one go that is deleted or reported', async () => {
    await allEmail(rows());
    const row = (id: string) => rowScope(buildThreads(S().emails).find((thread) => thread.threadId === id)!);
    fileConversations('move', row('A'), 'f-Clients');
    await settled();
    expect(box.where()).toMatchObject({ a: 'Clients' });
    expect(listed()).toContain('a');
    expect(told).toHaveBeenLastCalledWith('Moved. It stays in this list, which shows mail of every folder.');
    fileConversations('move', row('B'), 'f-Trash');
    await settled();
    expect(listed()).not.toContain('b');
    removeConversations('spam', row('A'));
    await settled();
    expect(box.where()).toMatchObject({ a: 'Spam' });
    expect(listed()).toEqual(['done', 'filed', 'own']);
  });

  // Breaks: the reader stays on the mail that was archived, where it used to go on to the next one.
  it('goes on to the next conversation in the reader', async () => {
    await allEmail(rows());
    setOnScreen(null);
    useEmailStore.setState({ selectedEmailId: 'b', viewMode: 'no-split' });
    removeConversations('archive', openScope()!);
    expect(S().selectedEmailId).toBe('a');
    await settled();
    expect(box.where()).toMatchObject({ b: 'Archive' });
    removeConversations('archive', openScope()!);
    expect(S().selectedEmailId).toBeNull();
    await settled();
    expect(listed()).toEqual(['a', 'b', 'done', 'filed', 'own']);
  });

  // Breaks: a refusal is passed over in silence, or the ticks are lost with "Cancel".
  it('says when it could not be done, and keeps the ticks', async () => {
    await allEmail(rows());
    tick('A', 'B');
    box.emails.bulkAction.mockResolvedValueOnce({ success: false, error: 'No.', data: { processedIds: [], failedIds: ['a', 'b'] } } as never);
    removeConversations('archive', tickedScope()!);
    await settled();
    expect(told).toHaveBeenCalledExactlyOnceWith('Could not archive 2 messages. No.');
    expect(tickedConversations()).toHaveLength(2);
    expect(S().emailsTotal).toBe(5);

    await allEmail(Array.from({ length: 21 }, (_, i) => mail(`m${i}`, `M${i}`, '|INBOX|read|')));
    useEmailStore.setState({ emailsTotal: 21 });
    tickOnly(S().emails.map((email) => email.threadId!));
    removeConversations('archive', tickedScope()!);
    await settled();
    useConfirmStore.getState().resolve(false);
    await settled();
    expect(tickedConversations()).toHaveLength(21);
    expect(new Set(Object.values(box.where()))).toEqual(new Set(['INBOX']));
  });

  // Breaks: in the Inbox an archived conversation stays on screen.
  it('is not the Inbox: there an archived row goes at once', async () => {
    await seed(rows(), { selectedFolderId: 'f-INBOX', selectedVirtualFolder: null });
    await S().refreshInboxView();
    setOnScreen(buildThreads(S().emails));
    tick('A');
    removeConversations('archive', tickedScope()!);
    expect(listed()).toEqual(['b']);
    await settled();
    expect(listed()).toEqual(['b']);
  });

  // THE regression (LT-034): Archive and Report spam did nothing for a mail in a folder that was opened
  // from a search or All Email: "only received mail in the Inbox is taken".
  it.each([['archive', 'Archive'], ['spam', 'Spam']] as const)('files mail that is not in the Inbox (%s)', async (action, folder) => {
    await allEmail(rows());
    useEmailStore.setState({ selectedEmailId: 'filed' });
    expect(removeConversations(action, openScope()!)).toBe(true);
    await settled();
    expect(box.where()).toMatchObject({ filed: folder });
  });

  // Breaks: part of a selection is left where it was, and nothing says so.
  it('says how many of the ticked ones it left alone, and why', async () => {
    await allEmail(rows());
    tick('A', 'D');
    removeConversations('archive', tickedScope()!);
    await settled();
    expect(told).toHaveBeenCalledExactlyOnceWith('1 of 2 conversations stays where it is. This mail is already archived.');
    expect(box.where()).toMatchObject({ a: 'Archive', done: 'Archive' });

    await allEmail(rows());
    tick('B', 'D', 'O');
    told.mockClear();
    removeConversations('spam', keyScope()!);
    await settled();
    expect(told).toHaveBeenCalledExactlyOnceWith('1 of 3 conversations stays where it is. Nothing was reported as spam: this is mail you sent.');
    expect(box.where()).toMatchObject({ b: 'Spam', done: 'Spam', own: 'Sent' });
  });
});

describe('a conversation with an answer that was not sent yet', () => {
  const rows = () => [mail('a', 'A', '|INBOX|read|'), mail('a2', 'A', '|INBOX|read|'), mail('own', 'A', '|Sent|read|'), mail('unsent', 'A', '|Drafts|draft|read|')];

  // THE regression: Delete threw the unsent answer away with the conversation. And
  // where it stays, the highlight must not stay on it, or the next press takes it.
  it.each(['All Email', 'Inbox'])('keeps the answer, however often Delete is pressed (%s)', async (where) => {
    await seed(rows(), where === 'Inbox' ? { selectedFolderId: 'f-INBOX', selectedVirtualFolder: null } : {});
    await S().refreshInboxView();
    setOnScreen(buildThreads(S().emails));
    useEmailStore.setState({ highlightedEmailId: 'a2' });
    for (let press = 0; press < 2; press++) {
      const scope = keyScope();
      if (scope) removeConversations('delete', scope);
      await settled();
      setOnScreen(buildThreads(S().emails));
    }
    expect(box.where()).toEqual({ a: 'Trash', a2: 'Trash', own: 'Trash', unsent: 'Drafts' });
    expect(S().highlightedEmailId).toBeNull();
    // All Email goes on listing it, as a row of its own; the Inbox has nothing to list.
    const live = S().emails.filter((email) => !email.tags?.includes('|Trash|')).map((email) => email.id);
    expect(live).toEqual(where === 'Inbox' ? [] : ['unsent']);
  });

  // Breaks: the reader stays open on the answer that was left, and the next Delete takes it.
  it('closes the reader, or goes on to the next mail', async () => {
    await allEmail([...rows(), mail('b', 'B', '|INBOX|read|')]);
    setOnScreen(null);
    useEmailStore.setState({ selectedEmailId: 'a2', threadEmails: rows(), viewMode: 'no-split' });
    removeConversations('delete', openScope()!);
    await settled();
    expect(['b', null]).toContain(S().selectedEmailId);
    expect(box.where()).toMatchObject({ a: 'Trash', a2: 'Trash', unsent: 'Drafts', b: 'INBOX' });
  });
});

describe('Trash, just after a delete', () => {
  // THE regression (LT-077): a mail deleted a moment ago was missing in Trash until the next refresh.
  it('lists the mail once its Undo is no longer on offer', async () => {
    await seed([mail('a', 'A', '|INBOX|read|'), mail('old', 'OLD', '|Trash|read|')], { selectedFolderId: 'f-INBOX', selectedVirtualFolder: null });
    await S().refreshInboxView();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const deleting = S().deleteEmail('a');
    await vi.advanceTimersByTimeAsync(10);
    await deleting;
    S().selectFolder('f-Trash');
    await vi.advanceTimersByTimeAsync(10);
    // It can still be taken back: until then no list shows it.
    expect(listed()).toEqual(['old']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(S().pendingDeletes).toEqual([]);
    expect(listed()).toEqual(['a', 'old']);
  });
});
