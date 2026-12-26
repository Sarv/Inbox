import type { EmailRecord } from '@sarvinbox/core';
import { describe, expect, it } from 'vitest';

import {
  detachedMailView, isOpenInTrash, mailViewOf, messagesFor, type MailViewState, type MessageAction,
} from '../../../../../src/components/email-list/bulk-selection';

/**
 * A mail opened where no folder is listed (a search in all mail, one the Inbox
 * Agent cited) is acted on by the rule of the folder it is in itself.
 *
 * What breaks if this file goes red: "Delete forever" on a mail found in Trash
 * sends the live mail of its conversation to Trash without asking, and leaves
 * the mail it was pressed for where it is.
 */
const folders = [
  { id: 'inbox', path: 'INBOX', name: 'INBOX' }, { id: 'bin', path: 'Papierkorb', name: 'Papierkorb', specialUse: '\\Trash' },
  { id: 'trash', path: 'Trash', name: 'Trash' }, { id: 'spam', path: 'Spam', name: 'Spam', specialUse: '\\Junk' },
  { id: 'all', path: '[Gmail]/All Mail', name: 'All Mail', specialUse: '\\All' },
];
const row = (id: string, tags: string): EmailRecord => ({ id, tags, threadId: 't', date: 1, fromAddress: 'ann@example.test' }) as EmailRecord;
const ROWS = [row('live', '|INBOX|read|'), row('mine', '|Sent|read|'), row('gone', '|Trash|read|'), row('junk', '|Spam|read|')];
const search = (over: Partial<MailViewState> = {}) => mailViewOf({ folders, selectedVirtualFolder: 'virtual-unified', searchQuery: 'elm', searchFolderId: null, ...over });
/** `in:trash` in All Inboxes: main names the folder, and no id, because every account has its own. */
const inEveryTrash = search({ searchRange: { kind: 'folder', folder: { path: 'Trash', name: 'Trash' }, named: ['trash'] } as never });
const ids = (action: MessageAction, view = search(), open: string | null = 'gone', rows = ROWS) => messagesFor(action, rows, view, open).map((each) => each.id);

describe('a mail that is in Trash, opened where no folder is listed', () => {
  // THE regression: Delete took every message that was NOT in Trash.
  it.each([['a search in all mail', search()], ['in:trash in All Inboxes', inEveryTrash], ['a cited mail', detachedMailView({ folders })]])('is what every action takes: %s', (_name, view) => {
    expect(isOpenInTrash(ROWS[2], view)).toBe(true);
    for (const action of ['delete', 'move', 'copy', 'read', 'unread', 'label', 'restore'] as const) expect([action, ids(action, view)]).toEqual([action, ['gone']]);
  });

  // Breaks: Trash is known by its English name alone.
  it('is known by what its server calls Trash', () => {
    expect(isOpenInTrash(row('g', '|Papierkorb|'), search())).toBe(true);
    expect(isOpenInTrash(row('g', '|Trash Pandas|'), search())).toBe(false);
  });
});

describe('everything else keeps the rule of the view', () => {
  // Breaks: a conversation opened from All Email, a folder or a search in one, whose newest message was
  // deleted once, offers "Delete forever" for that old copy instead of deleting the conversation.
  it.each<[string, MailViewState]>([
    ['Inbox', { selectedFolderId: 'inbox' }], ['All Email', { selectedVirtualFolder: 'virtual-all' }], ['All Inboxes', { selectedVirtualFolder: 'virtual-unified' }],
    ['a search in Inbox', { selectedFolderId: 'inbox', searchQuery: 'elm', searchFolderId: 'inbox' }],
    ["a search in Gmail's All Mail", { selectedFolderId: 'all', searchQuery: 'elm', searchFolderId: 'all' }],
  ])('%s', (_name, state) => {
    const view = mailViewOf({ folders, ...state });
    expect(isOpenInTrash(ROWS[2], view)).toBe(false);
    expect(ids('delete', view)).toEqual(['live', 'mine', 'junk']);
  });

  // Breaks: "Delete forever" stands over a live mail (opened from a notification while Trash is the
  // open folder) and moves it to Trash.
  it('a live mail is never one to delete forever', () => {
    for (const view of [mailViewOf({ folders, selectedFolderId: 'trash' }), search(), detachedMailView({ folders })]) {
      expect(isOpenInTrash(ROWS[0], view)).toBe(false);
      expect(ids('delete', view, 'live')).toEqual(['live', 'mine', 'junk']);
    }
  });

  // Breaks: ticked rows and hover buttons, which name no open mail, act on Trash copies.
  it('rows of the list are not affected', () => {
    expect(ids('delete', search(), null)).toEqual(['live', 'mine', 'junk']);
  });
});

describe('a mail that is in Spam, opened where no folder is listed', () => {
  // THE regression: a spam mail names a message of a real conversation to stand in it, and Delete on
  // the spam took the real mail with it, unlike in the Spam folder.
  it('is taken alone', () => {
    for (const view of [search(), detachedMailView({ folders })]) {
      for (const action of ['delete', 'archive', 'notspam', 'move'] as const) expect([action, ids(action, view, 'junk')]).toEqual([action, ['junk']]);
      expect(ids('spam', view, 'junk')).toEqual([]);
    }
    expect(ids('delete', mailViewOf({ folders, selectedVirtualFolder: 'virtual-all' }), 'junk')).toEqual(['live', 'mine', 'junk']);
  });
});
