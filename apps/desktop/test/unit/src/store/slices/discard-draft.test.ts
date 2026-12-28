import { afterEach, describe, expect, it, vi } from 'vitest';

// Discarding a draft optimistically: the one on screen, and nothing beside it.
// What breaks if this file goes red: throwing away one draft takes the others of
// the conversation with it (WX-1), among them the long answer the user had saved
// there; or a sent copy that kept a stale `|draft|` tag (the reader's own reply)
// vanishes from the open thread.

const FOLDERS = [
  { id: 'f1', path: 'INBOX', name: 'INBOX', specialUse: null },
  { id: 'f2', path: 'INBOX.Drafts', name: 'Drafts', specialUse: '\\Drafts' },
  { id: 'f3', path: 'INBOX.Sent', name: 'Sent', specialUse: '\\Sent' },
];

const loadSlice = async (seed: Record<string, any>, remove: () => Promise<unknown>) => {
  vi.resetModules();
  (globalThis as any).window = { electronAPI: { drafts: { delete: vi.fn(remove), debug: vi.fn() } } };
  const mod = await import('../../../../../src/store/slices/email-actions-slice');
  let state: any = {};
  const set = (patch: any) => { state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }; };
  const get = () => state;
  const slice = mod.createEmailActionsSlice(set, get, {} as any);
  state = {
    emails: [], searchResults: [], threadEmails: [], sectionData: {},
    folders: FOLDERS,
    viewAccountId: null,
    ...slice,
    ...seed,
  };
  return { get, actions: slice as any, bridge: (globalThis as any).window.electronAPI.drafts };
};

const row = (id: string, tags: string, threadId = 't1') => ({ id, messageId: `<${id}>`, threadId, tags, date: 1_000 });

const THREAD = [
  row('inbox', '|INBOX|read|'),
  row('sent-std', '|Sent|draft|'),
  row('sent-gmail', '|[Gmail]/Sent Mail|draft|'),
  row('sent-path', '|INBOX.Sent|draft|'),
  row('mirror', '|draft|'),
  row('synced', '|INBOX.Drafts|'),
];
const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);

afterEach(() => {
  delete (globalThis as any).window;
  vi.restoreAllMocks();
});

describe('discardDraft — the draft on screen, and only that', () => {
  // THE regression (WX-1): the other draft of the conversation stays on screen,
  // and main is not told of the conversation, whose drafts it would delete too.
  // CHANGED on purpose: every draft of the thread used to go with it.
  it('keeps the other draft of the conversation, and the sent copies', async () => {
    const { get, actions, bridge } = await loadSlice({ threadEmails: THREAD, emails: [row('mirror', '|draft|')] }, async () => ({ success: true }));
    await actions.discardDraft('<mirror>', 't1', 'acct-a');
    expect(ids(get().threadEmails)).toEqual(['inbox', 'sent-std', 'sent-gmail', 'sent-path', 'synced']);
    expect(ids(get().emails)).toEqual([]);
    expect(bridge.delete).toHaveBeenCalledExactlyOnceWith({ messageId: '<mirror>', accountId: 'acct-a' });
  });

  // Breaks: a draft synced from a provider's own Drafts folder cannot be thrown away.
  it('discards a draft that is tagged with its provider folder only', async () => {
    const { get, actions } = await loadSlice({ threadEmails: THREAD }, async () => ({ success: true }));
    await actions.discardDraft('<synced>', 't1', 'acct-a');
    expect(ids(get().threadEmails)).toEqual(['inbox', 'sent-std', 'sent-gmail', 'sent-path', 'mirror']);
  });

  // Only the discarded thread is touched: another thread's draft stays.
  it('leaves another thread\'s draft alone', async () => {
    const other = row('elsewhere', '|draft|', 't2');
    const { get, actions } = await loadSlice({ emails: [other], threadEmails: THREAD }, async () => ({ success: true }));
    await actions.discardDraft('<mirror>', 't1', 'acct-a');
    expect(ids(get().emails)).toEqual(['elsewhere']);
  });

  // Failure path: the server delete fails (a connection blip) — the drafts
  // removed optimistically come back, and the sent copies were never touched.
  it('restores the removed drafts when the delete fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { get, actions } = await loadSlice({ threadEmails: THREAD }, async () => ({ success: false, error: 'ECONNRESET' }));
    await actions.discardDraft('<mirror>', 't1', 'acct-a');
    expect(ids(get().threadEmails).sort()).toEqual(ids(THREAD).sort());
  });

  // Breaks: a deleted draft comes back into the list and the open thread, because
  // the list could not be read again after it.
  it('keeps the draft away when only the list could not be read again', async () => {
    const refreshInboxView = vi.fn(async () => { throw new Error('storage is busy'); });
    const { get, actions } = await loadSlice(
      { threadEmails: THREAD, emails: [row('mirror', '|draft|')], selectedFolderId: 'f2', refreshInboxView },
      async () => ({ success: true }),
    );
    await actions.discardDraft('<mirror>', 't1', 'acct-a');
    expect(refreshInboxView).toHaveBeenCalledOnce();
    expect(ids(get().emails)).toEqual([]);
    expect(ids(get().threadEmails)).toEqual(['inbox', 'sent-std', 'sent-gmail', 'sent-path', 'synced']);
  });
});
