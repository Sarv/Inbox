import { describe, expect, it } from 'vitest';

import { readerCurrentUserEmail, readerIsInSpam } from '../../../../../src/components/email-detail/reader-options';

const accounts = [{ id: 'active', email: 'rc@primary.example' }, { id: 'source', email: 'sales@secondary.example' }];

describe('embedded mail reader context', () => {
  it('uses the source account identity for a Sent message addressed to an external customer', () => {
    expect(readerCurrentUserEmail({ threadOnly: true, threadAccountId: 'source', accounts, fallback: 'rc@primary.example' })).toBe('sales@secondary.example');
    expect(readerCurrentUserEmail({ threadAccountId: 'source', accounts, fallback: 'rc@primary.example' })).toBe('rc@primary.example');
  });

  // Breaks: a cited or found mail gets "Not spam" from the folder that happens to be open behind it.
  it('shows normal Sent actions even when the background mailbox is Spam', () => {
    expect(readerIsInSpam({ threadOnly: true, tags: '|Sent Items|', selectedFolder: { path: '[Gmail]/Spam' } })).toBe(false);
  });

  // Breaks: a search in all mail, started from Spam, offers "Not spam" for a mail that is in the
  // Inbox, or a search result that IS in Spam cannot be taken out of it.
  it("goes by the open mail's own folder while a search shows mail of every folder", () => {
    const folders = [{ path: 'Papierkorb', specialUse: '\\Trash' }, { path: 'Unerwünscht', specialUse: '\\Junk' }];
    const found = (tags: string | null) => readerIsInSpam({ searching: true, tags, selectedFolder: null, folders });
    expect([found('|INBOX|read|'), found('|Papierkorb|'), found('|Unerwünscht|'), found(null)]).toEqual([false, false, true, false]);
    // A search IN Spam is a list of Spam.
    expect(readerIsInSpam({ searching: true, tags: '|INBOX|', selectedFolder: folders[1], folders })).toBe(true);
  });

  it('uses the cited message folders after it is moved, preserving ordinary Mail folder behavior', () => {
    expect(readerIsInSpam({ threadOnly: true, tags: '|Junk Email|', selectedFolder: { path: 'INBOX' } })).toBe(true);
    expect(readerIsInSpam({ tags: '|Sent|', selectedFolder: { path: 'Junk Email' } })).toBe(true);
    expect(readerIsInSpam({ tags: '|Junk Email|', selectedFolder: null })).toBe(false);
  });
});
