import type { EmailRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';

import { getPageSizeForState } from '../../../../src/store/helpers';
import { inboxProblemInView, listScopeKey } from '../../../../src/store/inbox-scope';
import { pagedListOf } from '../../../../src/store/paged-list';
import { createEmailActionsSlice } from '../../../../src/store/slices/email-actions-slice';
import { createEmailsSlice } from '../../../../src/store/slices/emails-slice';
import { createSearchAISlice } from '../../../../src/store/slices/search-ai-slice';

/**
 * Every list that is not an inbox in its sections: a folder, a label, All Email,
 * Starred, Important, Snoozed. One page of conversations, and above it the
 * number of conversations there are.
 *
 * What breaks if this file goes red: "26-50 of 38" over a folder of 60, a label
 * that says 2 while 3 are listed, a page that stays short after a delete so the
 * mail behind it cannot be reached, or a list that says it is empty when it
 * could not be read.
 */

type Row = EmailRecord;
const row = (id: string, over: Partial<Row> = {}): Row => ({
  id, threadId: `t-${id}`, tags: '|INBOX|read|', date: 1_000_000 - Number(id.replace(/\D/g, '') || 0), fromAddress: 'ann@example.test', ...over,
}) as Row;
/** `count` conversations of two messages each. */
const conversations = (count: number, from = 0) => Array.from({ length: count }, (_, i) => from + i)
  .flatMap((n) => [row(`a${n}`, { threadId: `t${n}` }), row(`b${n}`, { threadId: `t${n}` })]);
const threadsOf = (rows: Row[]) => [...new Set(rows.map((email) => email.threadId))];

let mail: Row[];
let fail: 'answer' | 'throw' | null;
let held: Array<() => void> | null;
let reads: Array<{ list: string; limit: number; offset: number }>;
const backfillChunk = vi.fn(async (_path: string): Promise<{ success: boolean; data?: { inserted: number } }> => ({ success: true, data: { inserted: 0 } }));

/** A page as main cuts it: whole conversations, newest first. */
async function page(list: string, limit: number, offset: number) {
  reads.push({ list, limit, offset });
  const threads = new Set(threadsOf(mail).slice(offset, offset + limit));
  const answer = { success: true, data: mail.filter((email) => threads.has(email.threadId)), total: threadsOf(mail).length };
  const failed = fail;
  if (held) await new Promise<void>((done) => { held!.push(done); });
  if (failed === 'throw') throw new Error('sentinel@example.test');
  return failed ? { success: false } : answer;
}
const view = (list: string) => async (limit: number, offset: number) => { const { total: _total, ...answer } = await page(list, limit, offset) as { total?: number }; return answer; };

function open(over: Record<string, unknown>) {
  const count = async () => (fail ? { success: false } : { success: true, data: Object.fromEntries(['all', 'starred', 'important', 'snoozed'].map((name) => [name, threadsOf(mail).length])) });
  const remove = async (id: string) => { mail = mail.filter((email) => email.id !== id); return { success: true }; };
  vi.stubGlobal('window', { alert: vi.fn(), electronAPI: {
    emails: {
      list: (folderId: string, limit: number, offset: number) => page(`folder ${folderId}`, limit, offset),
      getAll: view('all'), getStarred: view('starred'), getImportant: view('important'), getVirtualFolderCounts: count,
      archive: remove, moveToTrash: remove, moveToFolder: remove,
      bulkAction: async (ids: string[]) => { mail = mail.filter((email) => !ids.includes(email.id)); return { success: true, data: { processedIds: ids, failedIds: [] } }; },
    },
    snooze: { listEmails: ({ limit, offset }: { limit: number; offset: number }) => page('snoozed', limit, offset) },
    ai: { getByCategory: (name: string, limit: number, offset: number, _accountId?: string, withTotal?: boolean) => (withTotal ? page(`label ${name}`, limit, offset) : view(`label ${name}`)(limit, offset)) },
    imap: { backfillChunk },
    threads: { getEmails: async () => ({ success: true, data: [] }), get: async () => ({ success: true, data: [] }) },
  } });
  const store = createStore<any>((set, get, api) => ({
    ...createEmailsSlice(set, get, api), ...createEmailActionsSlice(set, get, api), ...createSearchAISlice(set, get, api),
    activeAccountId: 'work', accounts: [{ id: 'work', email: 'work@example.test' }],
    folders: [{ id: 'inbox', path: 'INBOX' }, { id: 'f-work', path: 'Work' }, { id: 'f-other', path: 'Other' }, { id: 'trash', path: 'Trash', specialUse: '\\Trash' }],
    selectedFolderId: null, selectedVirtualFolder: null, viewingSnoozed: false, viewingAICategory: null, viewingSection: null, viewingSectionPageSize: 0,
    searchQuery: '', searchResults: [], activeInboxFilter: null, pendingDeletes: [], inboxType: 'priority_first',
    inboxSections: [{ id: 's1', filter: 'important', maxItems: 5 }], connected: true,
    loadFolders: vi.fn(async () => {}), refreshCategoryCounts: vi.fn(async () => {}), refreshUnreadSummary: vi.fn(async () => {}), loadThread: vi.fn(async () => {}),
    ...over,
  }));
  return { get: store.getState, set: store.setState };
}

const LISTS: Array<[string, string, Record<string, unknown>]> = [
  ['a folder', 'folder f-work', { selectedFolderId: 'f-work' }],
  ['a label', 'label Bills', { selectedVirtualFolder: 'label:Bills' }],
  ['All Email', 'all', { selectedVirtualFolder: 'virtual-all' }],
  ['Starred', 'starred', { selectedVirtualFolder: 'virtual-starred' }],
  ['Important', 'important', { selectedVirtualFolder: 'virtual-important' }],
  ['Snoozed', 'snoozed', { viewingSnoozed: true }],
];

beforeEach(() => {
  mail = []; fail = null; held = null; reads = [];
  backfillChunk.mockReset().mockResolvedValue({ success: true, data: { inserted: 0 } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe.each(LISTS)('%s', (_name, list, over) => {
  const sizeOf = (state: Parameters<typeof getPageSizeForState>[0]) => getPageSizeForState(state);

  // Breaks: rows are conversations and the number above them counts messages, or
  // the other way round: "1-25 of 124" over 62, or a "next" that leads nowhere.
  it('counts its pages, its rows and its total in conversations', async () => {
    const { get } = open(over);
    const size = sizeOf(get());
    mail = conversations(size + 3);
    await get().goToEmailPage(0);
    expect(get()).toMatchObject({ emailsPage: 0, emailsOffset: size, emailsTotal: size + 3, hasMoreEmails: true, loadingMoreEmails: false });
    await get().goToEmailPage(1);
    expect(reads.map((read) => read.offset)).toEqual([0, size]);
    expect(reads.every((read) => read.list === list && read.limit === size)).toBe(true);
    expect(get()).toMatchObject({ emailsPage: 1, emailsOffset: size + 3, emailsTotal: size + 3, hasMoreEmails: false });
    expect(threadsOf(get().emails)).toEqual(threadsOf(mail).slice(size));
  });

  // Breaks: mail arrives or a filter moves it here while the list is open, and it
  // goes on saying the number it had: "it says 2 but there are 3".
  it('has its page and its number right after a change behind it', async () => {
    const { get } = open(over);
    mail = conversations(2, 10);
    await get().goToEmailPage(0);
    mail = conversations(3, 9);
    await get().refreshInboxView();
    expect(get()).toMatchObject({ emailsTotal: 3, hasMoreEmails: false });
    expect(threadsOf(get().emails)).toEqual(['t9', 't10', 't11']);
    const shown = get().emails;
    await get().refreshInboxView(); // nothing new: the rows are not drawn again
    expect(get().emails).toBe(shown);
  });

  // Breaks: a page emptied by hand stays short, its number stays, and the mail
  // behind it is only reached by leaving the list and coming back.
  it('is filled up again when mail is taken out of it, one by one or several at once', async () => {
    const { get } = open(over);
    const size = sizeOf(get());
    mail = conversations(size + 4).filter((email) => email.id.startsWith('a'));
    await get().goToEmailPage(0);
    await get().archiveEmail('a0');
    expect(get().emailsTotal).toBe(size + 3);
    expect(threadsOf(get().emails)).toHaveLength(size);
    await get().bulkRemoveEmails(['a1', 'a2'], 'archive');
    await vi.waitFor(() => expect(threadsOf(get().emails)).toHaveLength(size));
    expect(get()).toMatchObject({ emailsTotal: size + 1, hasMoreEmails: true });
    expect(threadsOf(get().emails)[0]).toBe('t3');
  });

  // Breaks: the last mail of the last page is archived and the reader stands on
  // an empty page.
  it('goes to the page before when the last one is empty', async () => {
    const { get } = open(over);
    const size = sizeOf(get());
    mail = conversations(size + 1).filter((email) => email.id.startsWith('a'));
    await get().goToEmailPage(0);
    await get().goToEmailPage(1);
    await get().archiveEmail(`a${size}`);
    expect(get()).toMatchObject({ emailsPage: 0, emailsTotal: size, hasMoreEmails: false });
    expect(threadsOf(get().emails)).toHaveLength(size);
  });

  // Breaks: "No emails here" over a list that could not be read, or rows that
  // vanish when a refresh fails. Unreadable is not empty.
  it.each(['answer', 'throw'] as const)('says when it could not be read (%s), and keeps its rows', async (how) => {
    const problem = list === 'snoozed' ? 'Could not load your snoozed emails.' : 'Could not load your mail.';
    fail = how;
    const { get } = open(over);
    await get().goToEmailPage(0);
    expect(inboxProblemInView(get())).toBe(problem);
    fail = null;
    mail = conversations(2);
    await get().goToEmailPage(0);
    expect(inboxProblemInView(get())).toBeNull();
    fail = how;
    await get().refreshInboxView();
    expect(inboxProblemInView(get())).toBe(problem);
    expect(get()).toMatchObject({ emailsTotal: 2, loadingMoreEmails: false });
    expect(get().emails).toHaveLength(4);
    // Another list has no problem of its own.
    expect(inboxProblemInView({ ...get(), selectedFolderId: 'f-other', selectedVirtualFolder: null, viewingSnoozed: false })).toBeNull();
  });

  // Breaks: the mail of the list the user just left, or of the account they just
  // left, is written over the one they went to.
  it.each([
    ['another list', { selectedFolderId: 'f-other', selectedVirtualFolder: null, viewingSnoozed: false }],
    ['the same list of another account', { activeAccountId: 'home' }],
  ])('drops an answer that comes after the user went to %s', async (_where, next) => {
    const { get, set } = open(over);
    mail = conversations(2);
    held = [];
    const reading = get().goToEmailPage(0);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    set({ ...next, emails: [row('mine')], emailsTotal: 1 });
    held.forEach((answer) => answer());
    await reading;
    expect(get().emails.map((email: Row) => email.id)).toEqual(['mine']);
    expect(get().emailsTotal).toBe(1);
  });
});

describe('older mail that is only on the server', () => {
  const FOLDERS = [{ id: 'f-work', path: 'Work', totalCount: 1, serverMessageCount: 9 }];

  // Breaks: a folder ends at the mail this computer has, and "next" never comes.
  it('is asked for at the end of a folder, and its page is read again', async () => {
    const { get } = open({ selectedFolderId: 'f-work', folders: FOLDERS });
    mail = conversations(1);
    backfillChunk.mockImplementationOnce(async () => { mail = conversations(3); return { success: true, data: { inserted: 4 } }; });
    await get().goToEmailPage(0);
    await vi.waitFor(() => expect(get().emailsTotal).toBe(3));
    expect(backfillChunk).toHaveBeenCalledWith('Work');
  });

  // Breaks: scrolling All Email or a label asks the server for one folder's mail.
  it.each([['All Email', { selectedVirtualFolder: 'virtual-all' }], ['a label', { selectedVirtualFolder: 'label:Bills' }], ['Snoozed', { viewingSnoozed: true }]])('is not asked for by %s', async (_name, over) => {
    const { get } = open({ ...over, folders: FOLDERS });
    mail = conversations(1);
    await get().goToEmailPage(0);
    await Promise.resolve();
    expect(backfillChunk).not.toHaveBeenCalled();
  });
});

describe('one row of the list', () => {
  // Breaks: a mail of another account in All Inboxes is read again in the wrong
  // mailbox, and shows that one's mail with the same number.
  it('is read again from its own account, and stays as it is when that fails', async () => {
    const mine = row('m1', { accountId: 'home' } as never);
    const { get, set } = open({ selectedVirtualFolder: 'virtual-all', emails: [mine] });
    const read = vi.fn(async (): Promise<unknown> => ({ success: true, data: { ...mine, tags: '|INBOX|' } }));
    (window as unknown as { electronAPI: { emails: Record<string, unknown> } }).electronAPI.emails.get = read;
    await get().loadEmail('m1');
    expect(read).toHaveBeenCalledExactlyOnceWith('m1', 'home');
    expect(get().emails[0].tags).toBe('|INBOX|');
    const shown = get().emails;
    read.mockResolvedValueOnce({ success: false });
    await get().loadEmail('m1');
    read.mockRejectedValueOnce(new Error('sentinel@example.test'));
    await get().loadEmail('m1');
    expect(get().emails).toBe(shown);
    set({ emails: [] });
  });

  // Breaks: a mail is closed and nothing in the list says where it was.
  it('is highlighted when its mail is closed', () => {
    const { get } = open({ selectedFolderId: 'f-work', emails: conversations(2), selectedEmailId: 'b1', threadEmails: conversations(1, 1), viewAccountId: 'work' });
    get().clearSelectedEmail();
    expect(get()).toMatchObject({ selectedEmailId: null, viewAccountId: null, threadEmails: [] });
    expect(['a1', 'b1']).toContain(get().highlightedEmailId);
  });
});

describe('which list is open', () => {
  // Breaks: a view that lists no mail of its own, or an AI category (which has
  // its own query), is read as a folder: its rows are replaced.
  it.each<[string, Record<string, unknown>]>([
    ['nothing', {}],
    ['the Outbox', { selectedVirtualFolder: 'virtual-outbox' }],
    ['Follow-ups', { selectedVirtualFolder: 'virtual-follow-ups' }],
    ['an AI category', { selectedFolderId: 'f-work', viewingAICategory: 'invoices' }],
    ['the inbox in its sections', { selectedFolderId: 'inbox' }],
  ])('is no paged list for %s', async (_name, over) => {
    const { get } = open(over);
    expect(pagedListOf(get())).toBeNull();
    await get().refreshInboxView();
    expect(reads).toEqual([]);
  });

  // Breaks: two lists share a name, and the rows of one are shown in the other.
  it('names every list differently, per account', () => {
    const { get } = open({});
    const states = [...LISTS.map(([, , over]) => over), { selectedFolderId: 'f-other' }, { selectedVirtualFolder: 'label:Trips' }, { selectedFolderId: 'f-work', activeAccountId: 'home' }];
    const keys = states.map((over) => listScopeKey({ ...get(), ...over } as never));
    expect(new Set(keys).size).toBe(states.length);
  });
});
