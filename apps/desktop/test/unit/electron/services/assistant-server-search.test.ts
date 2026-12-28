import { beforeEach, describe, expect, it, vi } from 'vitest';

import { searchAssistantServer } from '../../../../electron/services/assistant-server-search';

// The Inbox Agent's way to the mail server. A regression looks like "I could
// not find it" for mail that is there, or one account's search answered with
// another account's mail.

const h = vi.hoisted(() => ({ connect: vi.fn(), requireStorage: vi.fn(), serverSearch: vi.fn() }));
vi.mock('../../../../electron/services/account-target', () => ({ requireAccountStorage: h.requireStorage }));
vi.mock('../../../../electron/services/assistant-mailbox-download', () => ({ ensureAssistantMailboxConnection: h.connect }));

const storage = {
  getFolderByPath: vi.fn(async (): Promise<{ id: string } | null> => ({ id: 'f1' })),
  getEmailUidsInFolder: vi.fn(async () => [{ id: 'e7', uid: 7 }, { id: 'e9', uid: 9 }]),
};

beforeEach(() => {
  vi.clearAllMocks();
  h.connect.mockResolvedValue({ storage, syncEngine: { serverSearch: h.serverSearch } });
  h.requireStorage.mockResolvedValue(storage);
  h.serverSearch.mockResolvedValue({ matched: 3, alreadyLocal: 1, inserted: 2, uids: [9, 8, 7] });
});

describe('searchAssistantServer', () => {
  // Breaks: matches are downloaded but the agent never learns which they were.
  it('returns the matches as local emails, newest first', async () => {
    const signal = new AbortController().signal;
    // UID 8 has no local row (it was filed under another folder): left out, still counted.
    expect(await searchAssistantServer('a', 'INBOX', { textQuery: 'invoice' }, { limit: 30, signal })).toEqual({ matched: 3, downloaded: 2, emailIds: ['e9', 'e7'] });
    expect(h.connect).toHaveBeenCalledExactlyOnceWith('a', signal);
    expect(h.serverSearch).toHaveBeenCalledExactlyOnceWith('INBOX', { text: 'invoice' }, { maxFetch: 30, withUids: true });
  });

  // Breaks: a search the server refused is reported as "no matches".
  it('keeps "could not search" apart from "nothing matched"', async () => {
    h.serverSearch.mockResolvedValueOnce(null);
    expect(await searchAssistantServer('a', 'INBOX', { from: 'x' }, { limit: 5 })).toBeNull();
    h.serverSearch.mockResolvedValueOnce({ matched: 0, alreadyLocal: 0, inserted: 0 });
    expect(await searchAssistantServer('a', 'INBOX', { from: 'x' }, { limit: 5 })).toEqual({ matched: 0, downloaded: 0, emailIds: [] });
    storage.getFolderByPath.mockResolvedValueOnce(null);
    expect(await searchAssistantServer('a', 'INBOX', { from: 'x' }, { limit: 5 })).toEqual({ matched: 3, downloaded: 2, emailIds: [] });
  });

  // Breaks: an empty query asks the server for a whole folder.
  it('refuses a search with no term before connecting', async () => {
    await expect(searchAssistantServer('a', 'INBOX', { isUnread: true }, { limit: 5 })).rejects.toThrow('something to search for');
    expect(h.connect).not.toHaveBeenCalled();
  });

  // Breaks: an account removed or replaced mid-search answers with the other account's mail.
  it('throws when the account changed, cannot connect, or the user stopped', async () => {
    h.requireStorage.mockResolvedValueOnce({});
    await expect(searchAssistantServer('a', 'INBOX', { from: 'x' }, { limit: 5 })).rejects.toThrow('changed');
    h.connect.mockRejectedValueOnce(new Error('offline'));
    await expect(searchAssistantServer('a', 'INBOX', { from: 'x' }, { limit: 5 })).rejects.toThrow('offline');
    const controller = new AbortController();
    h.serverSearch.mockImplementationOnce(() => { controller.abort(new Error('stopped')); return new Promise(() => {}); });
    await expect(searchAssistantServer('a', 'INBOX', { from: 'x' }, { limit: 5, signal: controller.signal })).rejects.toThrow('stopped');
  });
});
