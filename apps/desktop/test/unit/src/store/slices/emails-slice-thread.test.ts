import { afterEach, describe, expect, it, vi } from 'vitest';

// CategoryBadges is imported by the slice for its cache-clear helper; nothing
// here touches it, so a stub keeps the module graph free of IPC.
vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({
  clearCategoryBadgeCache: vi.fn(),
}));

import { createEmailsSlice } from '../../../../../src/store/slices/emails-slice';

import { sliceOver } from './slice-over';

/**
 * The open thread's rows (`loadThread`) and the "new message in this
 * conversation" banner (`noteNewEmailForOpenThread`).
 *
 * What breaks if this file goes red: a draft saved into the thread the reader
 * is typing in raises "New message" over their own draft; the reply box loses
 * the draft it is seeded from; or a message deleted into Gmail's or Outlook's
 * trash reappears in the conversation.
 */

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  threadId: 't1',
  tags: '|INBOX|',
  date: 1_000,
  fromAddress: 's@x.com',
  rawBody: '<p>body</p>',
  cleanBody: 'body',
  ...over,
});

const FOLDERS = [
  { id: 'f1', path: 'INBOX', name: 'INBOX', specialUse: null },
  { id: 'f2', path: 'INBOX.Drafts', name: 'Drafts', specialUse: '\\Drafts' },
];

function harness(api: Record<string, unknown>, initial: Record<string, unknown> = {}) {
  const state: Record<string, any> = {
    threadEmails: [],
    pendingThreadEmailIds: [],
    selectedEmailId: null,
    viewAccountId: 'acct-a',
    folders: FOLDERS,
    loadingThread: false,
    ...initial,
  };
  (globalThis as any).window = { electronAPI: { emails: api } };
  const set = (patch: Record<string, any>) => { Object.assign(state, patch); };
  const holder: { slice?: any } = {};
  // The slice carries its own initial values; the harness state wins over them.
  const get = () => ({ ...holder.slice, ...state });
  holder.slice = sliceOver(createEmailsSlice, set, get);
  return { state, slice: holder.slice };
}

afterEach(() => { delete (globalThis as any).window; });

describe('loadThread', () => {
  it('does not resurrect source rows after the reader closes during the load', async () => {
    let finish!: (value: { success: boolean; data: unknown[] }) => void;
    const h = harness({ getThread: () => new Promise(resolve => { finish = resolve; }) }, { selectedEmailId: 'source' });
    const loading = h.slice.loadThread('t1');
    h.state.selectedEmailId = null;
    finish({ success: true, data: [row('source')] });
    await loading;
    expect(h.state.threadEmails).toEqual([]);
  });

  it('does not apply rows after an owning account changes with identical message IDs', async () => {
    let finish!: (value: { success: boolean; data: unknown[] }) => void;
    const h = harness({ getThread: () => new Promise(resolve => { finish = resolve; }) }, { selectedEmailId: 'same-id', viewAccountId: 'acct-a' });
    const loading = h.slice.loadThread('t1');
    h.state.viewAccountId = 'acct-b';
    finish({ success: true, data: [row('same-id')] });
    await loading;
    expect(h.state.threadEmails).toEqual([]);
  });
  const load = async (rows: unknown[]) => {
    const h = harness({ getThread: async () => ({ success: true, data: rows }) });
    await h.slice.loadThread('t1');
    return (h.state.threadEmails as Array<{ id: string }>).map((each) => each.id);
  };

  // Breaks (AI82-4): an answer the AI sent by itself puts the spinner over the
  // conversation, and the reply being written there is gone with what was typed.
  it.each([[undefined, true], [{ quiet: true }, false]])('shows the spinner only when it is not quiet (%o)', async (options, spins) => {
    let finish!: (value: { success: boolean; data: unknown[] }) => void;
    const h = harness({ getThread: () => new Promise(resolve => { finish = resolve; }) });
    const loading = h.slice.loadThread('t1', options);
    expect(h.state.loadingThread).toBe(spins);
    finish({ success: true, data: [row('a')] });
    await loading;
    expect(h.state.loadingThread).toBe(false);
    expect(h.state.threadEmails).toHaveLength(1);
  });

  // Breaks: "Show" on the "1 new message" bar takes the reply being written off the
  // page for a moment, and it comes back as an empty box.
  it('shows the new messages without the spinner', async () => {
    const h = harness({ getThread: async () => { spun.push(h.state.loadingThread); return { success: true, data: [row('a'), row('b')] }; } },
      { threadEmails: [row('a')], pendingThreadEmailIds: ['b'] });
    const spun: boolean[] = [];
    await h.slice.showPendingThreadMessages();
    expect(spun).toEqual([false]);
    expect(h.state.threadEmails).toHaveLength(2);
    expect(h.state.pendingThreadEmailIds).toEqual([]);
  });

  // The reply box is seeded from the thread's draft: dropping drafts here
  // (they are not MESSAGES — the view excludes them) would lose it.
  it('keeps a draft for the compose box', async () => {
    expect(await load([row('a'), row('d', { tags: '|INBOX.Drafts|' })])).toEqual(['a', 'd']);
  });

  // Regression: the trash check was `|Trash|`/`|Spam|`/`|Junk|` only, so a
  // message deleted in Gmail (`[Gmail]/Trash`) or Outlook (`Deleted Items`,
  // `Junk Email`) stayed in the conversation. Same folder list as the
  // membership predicate now.
  it('drops Trash and junk copies by the shared folder list', async () => {
    const ids = await load([
      row('a'),
      row('g', { tags: '|[Gmail]/Trash|' }),
      row('o', { tags: '|Deleted Items|' }),
      row('j', { tags: '|Junk Email|' }),
      row('t', { tags: '|Trash|' }),
    ]);
    expect(ids).toEqual(['a']);
  });

  it('drops an empty unsent draft', async () => {
    expect(await load([row('a'), row('d', { tags: '|draft|', rawBody: '', cleanBody: '' })])).toEqual(['a']);
  });

  // Breaks: an unfinished reply that so far holds only a file (the text of such a
  // mail is stored as one blank line) disappears from its conversation.
  it('keeps a draft that holds only an attached file', async () => {
    const onlyAFile = { rawBody: '\n', cleanBody: '', bodyEmpty: true, hasAttachments: true };
    expect(await load([row('a'), row('d', { tags: '|draft|', ...onlyAFile })])).toEqual(['a', 'd']);
  });

  // Breaks: the blank-draft filter used a bare `|draft|` check of its own, so
  // the reader's SENT reply — a Sent copy that kept a stale `|draft|` tag,
  // body not downloaded yet — vanished from the open thread. It is the ONE
  // draft predicate now, which also drops a blank provider-path draft.
  it('keeps a bodiless Sent copy with a stale draft tag, and drops a blank provider-path draft', async () => {
    const blank = { rawBody: '', cleanBody: '' };
    expect(await load([
      row('a'),
      row('sent', { tags: '|Sent|draft|', ...blank }),
      row('gsent', { tags: '|[Gmail]/Sent Mail|draft|', ...blank }),
      row('pd', { tags: '|INBOX.Drafts|', ...blank }),
    ])).toEqual(['a', 'sent', 'gsent']);
  });

  // The reader is in the Spam folder: the whole conversation is junk, and it
  // must still show — a draft reply alone does not make the junk copies
  // "filtered out successfully".
  it('keeps an all-junk conversation, even beside a draft', async () => {
    expect(await load([row('s1', { tags: '|Spam|' }), row('s2', { tags: '|Spam|' })])).toEqual(['s1', 's2']);
    expect(await load([row('s1', { tags: '|Spam|' }), row('d', { tags: '|draft|' })])).toEqual(['s1', 'd']);
  });

  // Breaks (LT-033): a deleted or reported reply cannot be read: Trash and Spam open the
  // conversation that lives on, beside "Delete forever" for the mail that is not shown.
  describe('opened from Trash or Spam', () => {
    const folders = [...FOLDERS, { id: 'f3', path: 'INBOX.Trash', name: 'Trash', specialUse: null }, { id: 'f4', path: 'Spam', name: 'Spam', specialUse: '\\Junk' }];
    const binned = row('second', { tags: '|INBOX.Trash|' });
    const asked = async (over: Record<string, unknown>) => {
      const getThread = vi.fn(async (..._args: unknown[]) => ({ success: true, data: [binned] }));
      const h = harness({ getThread }, {
        folders, viewAccountId: null, activeAccountId: 'acct-a', selectedFolderId: 'f3', selectedEmailId: 'second',
        emails: [binned], searchResults: [], searchQuery: '', ...over,
      });
      await h.slice.loadThread('t1');
      expect(h.state.threadEmails).toEqual([binned]); // what main sends is what is read
      return getThread.mock.lastCall!.slice(2);
    };

    it('asks for what that folder holds of it', async () => {
      expect(await asked({})).toEqual(['INBOX.Trash']);
      expect(await asked({ selectedFolderId: 'f4', emails: [row('second', { tags: '|Spam|' })] })).toEqual(['Spam']);
      // Read again after the row left the list, while the mail is still open.
      expect(await asked({ emails: [], threadEmails: [binned] })).toEqual(['INBOX.Trash']);
      // A search in Trash, started from another folder.
      expect(await asked({ selectedFolderId: 'f1', emails: [], searchQuery: 'x', searchFolderId: 'f3', searchResults: [binned] })).toEqual(['INBOX.Trash']);
    });

    it('asks for the whole conversation everywhere else', async () => {
      expect(await asked({ selectedFolderId: 'f1', emails: [row('second')] })).toEqual([]);
      expect(await asked({ selectedFolderId: null })).toEqual([]);
      // A search over all mail with Trash behind it.
      expect(await asked({ searchQuery: 'x', searchFolderId: null, searchResults: [row('second')] })).toEqual([]);
      // A source the Inbox Agent opened over the Trash list, and a mail of another account.
      expect(await asked({ emails: [], threadEmails: [row('second')] })).toEqual([]);
      expect(await asked({ emails: [] })).toEqual([]);
      expect(await asked({ viewAccountId: 'acct-b' })).toEqual([]);
    });
  });

  // The thread's account is stamped WITH its rows: the first-split cache is
  // keyed by thread id (the same id exists in every account), so its IPC must
  // name the account these rows came from — a missing account means the
  // cache calls go nowhere, a wrong one reads another mailbox's split.
  it('stamps threadAccountId as viewAccountId ?? activeAccountId', async () => {
    const getThread = vi.fn(async () => ({ success: true, data: [row('a')] }));
    const unified = harness({ getThread }, { viewAccountId: 'acct-b', activeAccountId: 'acct-a' });
    await unified.slice.loadThread('t1');
    expect(unified.state.threadAccountId).toBe('acct-b');
    expect(getThread).toHaveBeenCalledWith('t1', 'acct-b');

    const own = harness({ getThread }, { viewAccountId: null, activeAccountId: 'acct-a' });
    await own.slice.loadThread('t1');
    expect(own.state.threadAccountId).toBe('acct-a');

    const none = harness({ getThread }, { viewAccountId: null, activeAccountId: null });
    await none.slice.loadThread('t1');
    expect(none.state.threadAccountId).toBeNull();
  });

  // A failed load leaves the previous stamp alone with its previous rows —
  // never a new account beside old rows.
  it('does not re-stamp the account when the load fails', async () => {
    const h = harness(
      { getThread: async () => ({ success: false, error: 'db closed' }) },
      { viewAccountId: 'acct-b', threadAccountId: 'acct-a', threadEmails: [row('a')] },
    );
    await h.slice.loadThread('t1');
    expect(h.state.threadAccountId).toBe('acct-a');
    expect(h.state.threadEmails).toHaveLength(1);
  });

  it('clears the queued banner when the thread reloads', async () => {
    const h = harness({ getThread: async () => ({ success: true, data: [row('a')] }) }, { pendingThreadEmailIds: ['x'] });
    await h.slice.loadThread('t1');
    expect(h.state.pendingThreadEmailIds).toEqual([]);
  });
});

describe('noteNewEmailForOpenThread', () => {
  const open = (arrived: Record<string, unknown>) =>
    harness(
      { get: async () => ({ success: true, data: arrived }) },
      { selectedEmailId: 'a', threadEmails: [row('a')] },
    );

  // A real reply arriving over IDLE into the open thread raises the banner.
  it('queues a new message for the banner', async () => {
    const h = open(row('n', { tags: '|INBOX|' }));
    await h.slice.noteNewEmailForOpenThread('n');
    expect(h.state.pendingThreadEmailIds).toEqual(['n']);
  });

  // THE regression: saving a reply into the open thread (or the AI drafter
  // doing so) raised "New message in this conversation" over the draft the
  // reader was typing — for a local `|draft|` row and for a draft synced back
  // tagged only with the provider Drafts path.
  it('ignores a draft saved into the open thread', async () => {
    for (const tags of ['|draft|', '|INBOX.Drafts|', '|Drafts|']) {
      const h = open(row('d', { tags }));
      await h.slice.noteNewEmailForOpenThread('d');
      expect(h.state.pendingThreadEmailIds).toEqual([]);
    }
  });

  it('ignores mail for another thread', async () => {
    const h = open(row('n', { threadId: 't2' }));
    await h.slice.noteNewEmailForOpenThread('n');
    expect(h.state.pendingThreadEmailIds).toEqual([]);
  });
});

describe('noteNewEmailForOpenThread for a conversation of another account', () => {
  const opened = (over: Record<string, unknown> = {}) => {
    const get = vi.fn(async (id: string, _accountId?: string) => ({ success: true, data: row(id) }));
    return { get, h: harness({ get }, { activeAccountId: 'acct-b', threadAccountId: 'acct-a', selectedEmailId: 'a', threadEmails: [row('a')], ...over }) };
  };

  // Breaks: a reply arrives in the conversation that is open from All Inboxes, and
  // nothing says so because its account is not the active one.
  it('asks that account for its mail, and shows the note', async () => {
    const { get, h } = opened();
    await h.slice.noteNewEmailForOpenThread('n', 'acct-a');
    expect(get).toHaveBeenCalledExactlyOnceWith('n', 'acct-a');
    expect(h.state.pendingThreadEmailIds).toEqual(['n']);
  });

  // Breaks: the same conversation exists in two of the user's accounts, and the
  // copy that arrived in the other one is announced here.
  it('says nothing of mail that arrived in a different account', async () => {
    const { get, h } = opened();
    await h.slice.noteNewEmailForOpenThread('n', 'acct-c');
    await h.slice.noteNewEmailForOpenThread('n');
    expect(get).not.toHaveBeenCalled();
    expect(h.state.pendingThreadEmailIds).toEqual([]);
  });

  // Breaks: the note of one account's conversation appears over the same
  // conversation of another, opened while the mail was read.
  it('drops the note when another account\'s copy is open by then', async () => {
    const { get, h } = opened();
    get.mockImplementation(async (id: string) => { h.state.threadAccountId = 'acct-b'; return { success: true, data: row(id) }; });
    await h.slice.noteNewEmailForOpenThread('n', 'acct-a');
    expect(h.state.pendingThreadEmailIds).toEqual([]);
  });
});

describe('the thread loaders’ failure paths', () => {
  // A failed read must neither throw into the caller nor leave the spinner on.
  it('logs a failed thread read and clears the spinner', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness({ getThread: async () => { throw new Error('db closed'); } });
    await h.slice.loadThread('t1');
    expect(h.state.loadingThread).toBe(false);
    expect(error.mock.calls.some((call) => String(call[0]).includes('[EmailsSlice] Failed to load thread'))).toBe(true);
    expect(JSON.stringify(error.mock.calls)).not.toContain('db closed');
    error.mockRestore();
  });

  it('logs a failed lookup of an arriving email and queues nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = harness(
      { get: async () => { throw new Error('ipc down'); } },
      { selectedEmailId: 'a', threadEmails: [row('a')] },
    );
    await h.slice.noteNewEmailForOpenThread('n');
    expect(h.state.pendingThreadEmailIds).toEqual([]);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('noteNewEmailForOpenThread failed for n'))).toBe(true);
    // The error's own words can quote mail.
    expect(JSON.stringify(warn.mock.calls)).not.toContain('ipc down');
    warn.mockRestore();
  });
});
