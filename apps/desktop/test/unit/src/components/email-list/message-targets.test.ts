import type { EmailRecord } from '@sarvinbox/core';
import { describe, expect, it } from 'vitest';

import {
  detachedMailView, entryEmailId, leftoversOf, mailViewOf, messagesFor, nothingToActOn,
  type MailViewState, type MessageAction,
} from '../../../../../src/components/email-list/bulk-selection';
import { buildThreads } from '../../../../../src/utils/thread-utils';

/**
 * Which messages of a conversation each action touches, in every view.
 *
 * What breaks if this file goes red: mail the user did not mean moves with the
 * mail they did. Archiving a conversation from the Inbox took the user's own
 * reply out of Sent and an unsent draft out of Drafts, and brought a deleted
 * message back out of Trash. "Mark as unread" also marked the user's own reply
 * in Sent as unread, on the server too. Deleting a draft took the mail it answers.
 */

/** Two servers: plain names, and the paths Gmail uses. */
const PLAIN = { inbox: 'INBOX', sent: 'Sent', drafts: 'Drafts', trash: 'Trash', spam: 'Spam', archive: 'Archive', clients: 'Clients' };
const GMAIL = {
  inbox: 'INBOX', sent: '[Gmail]/Sent Mail', drafts: '[Gmail]/Drafts', trash: '[Gmail]/Trash', spam: '[Gmail]/Spam', archive: 'Archive', clients: 'Clients',
};
/** Names only the special-use flag explains. */
const LOCALISED = {
  inbox: 'INBOX', sent: 'INBOX.Gesendet', drafts: 'INBOX.Entwuerfe', trash: 'INBOX.Papierkorb', spam: 'INBOX.Werbemuell', archive: 'INBOX.Ablage', clients: 'Kunden',
};
type Paths = typeof PLAIN;

const SPECIAL_USE: Partial<Record<keyof Paths, string>> = { sent: '\\Sent', drafts: '\\Drafts', trash: '\\Trash', spam: '\\Junk', archive: '\\Archive' };
const foldersOf = (paths: Paths) => (Object.keys(paths) as (keyof Paths)[]).map((role) => ({
  id: role, path: paths[role], name: paths[role].split(/[/.]/).pop()!, specialUse: SPECIAL_USE[role] ?? null,
}));

let clock = 0;
const row = (id: string, tags: string): EmailRecord => ({
  id, tags, threadId: 'thread', date: 1_000 + ++clock, fromAddress: 'ann@example.test', fromName: 'Ann', toAddress: 'me@example.test',
}) as EmailRecord;

/** Everything one conversation can hold: two received, a filed one, your reply, your unsent reply, a deleted and a junked one. */
const conversation = (p: Paths) => [
  row('first', `|${p.inbox}|read|`),
  row('filed', `|${p.clients}|read|`),
  row('sent', `|${p.sent}|read|`),
  row('latest', `|${p.inbox}|`),
  row('draft', `|${p.drafts}|draft|`),
  row('deleted', `|${p.trash}|read|`),
  row('junk', `|${p.spam}|read|`),
];

type ViewName = keyof Paths | 'all' | 'search' | 'starred' | 'label' | 'snoozed' | 'unified';
const VIEWS: Record<ViewName, MailViewState> = {
  inbox: { selectedFolderId: 'inbox' }, sent: { selectedFolderId: 'sent' }, drafts: { selectedFolderId: 'drafts' },
  trash: { selectedFolderId: 'trash' }, spam: { selectedFolderId: 'spam' }, archive: { selectedFolderId: 'archive' }, clients: { selectedFolderId: 'clients' },
  all: { selectedVirtualFolder: 'virtual-all' }, starred: { selectedVirtualFolder: 'virtual-starred' }, label: { selectedVirtualFolder: 'label:Work' },
  unified: { selectedVirtualFolder: 'virtual-unified' }, snoozed: { viewingSnoozed: true }, search: { selectedFolderId: 'inbox', searchQuery: 'invoice' },
};

const LIVE = ['first', 'filed', 'sent', 'latest', 'draft', 'junk'];
/** Delete on a conversation: never the answer that is still being written. */
const DELETED = ['first', 'filed', 'sent', 'latest', 'junk'];
const RECEIVED_IN_INBOX = ['first', 'latest'];
const MESSAGES = ['first', 'filed', 'sent', 'latest'];
const ALL = ['first', 'filed', 'sent', 'latest', 'draft', 'deleted', 'junk'];

/** Views that show mail of every folder answer alike. */
const WIDE: Partial<Record<MessageAction, string[]>> = {
  delete: DELETED, archive: RECEIVED_IN_INBOX, spam: RECEIVED_IN_INBOX, move: ['first', 'filed', 'latest'], copy: ['first', 'filed', 'latest'],
  read: LIVE, unread: ['latest'], star: ['latest'], unstar: ALL, snooze: MESSAGES, unsnooze: LIVE, label: MESSAGES, unlabel: LIVE,
};

const EXPECTED: Record<ViewName, Partial<Record<MessageAction, string[]>>> = {
  inbox: { ...WIDE, move: RECEIVED_IN_INBOX, copy: RECEIVED_IN_INBOX },
  // Unread mail is counted beside the folder it is in: the one listed here is marked.
  clients: { ...WIDE, unread: ['filed'], archive: ['filed'], spam: ['filed'], move: ['filed'], copy: ['filed'] },
  // Your sent copies are not mail you received, and archived mail is archived.
  sent: { ...WIDE, archive: [], spam: [], move: ['sent'], copy: ['sent'] },
  archive: { ...WIDE },
  drafts: {
    delete: ['draft'], archive: [], spam: [], move: ['draft'], copy: ['draft'],
    read: ['draft'], unread: ['draft'], star: ['draft'], unstar: ['draft'], snooze: ['draft'], label: ['draft'], unlabel: ['draft'],
  },
  trash: {
    delete: ['deleted'], archive: ['deleted'], spam: ['deleted'], move: ['deleted'], copy: ['deleted'], restore: ['deleted'],
    read: ['deleted'], unread: ['deleted'], star: ['deleted'], unstar: ['deleted'], snooze: ['deleted'], label: ['deleted'], unlabel: ['deleted'],
  },
  spam: {
    delete: ['junk'], archive: ['junk'], spam: [], notspam: ['junk'], move: ['junk'], copy: ['junk'],
    read: ['junk'], unread: ['junk'], star: ['junk'], unstar: ['junk'], label: ['junk'], unlabel: ['junk'],
  },
  all: WIDE, search: WIDE, starred: WIDE, label: WIDE, snoozed: WIDE,
  // All Inboxes is the INBOX of several accounts: a row there acts as it does in Inbox.
  unified: { ...WIDE, move: RECEIVED_IN_INBOX, copy: RECEIVED_IN_INBOX },
};

const cases = (Object.keys(EXPECTED) as ViewName[]).flatMap((view) =>
  (Object.entries(EXPECTED[view]) as [MessageAction, string[]][]).map(([action, ids]) => ({ view, action, ids })));

describe.each([['plain folder names', PLAIN], ['Gmail', GMAIL], ['localised folders', LOCALISED]] as const)('%s', (_name, paths) => {
  // Breaks: the action takes a message the view's rule leaves alone, or misses one.
  it.each(cases)('$view: $action takes $ids', ({ view, action, ids }) => {
    const rows = conversation(paths);
    expect(messagesFor(action, rows, mailViewOf({ folders: foldersOf(paths), ...VIEWS[view] })).map((r) => r.id)).toEqual(ids);
  });
});

const folders = foldersOf(PLAIN);
const viewOf = (name: ViewName) => mailViewOf({ folders, ...VIEWS[name] });
const idsOf = (action: MessageAction, rows: EmailRecord[], view = viewOf('inbox'), openId?: string) =>
  messagesFor(action, rows, view, openId).map((r) => r.id);

// THE regression (LT-034): for a mail in a folder, opened from a search or All Email, Archive and
// Report spam said "only received mail in the Inbox is taken" and did nothing.
describe('a conversation with nothing in the Inbox, in a view of every folder', () => {
  const filed = (paths: Paths) => [
    row('filed', `|${paths.clients}|read|`), row('own', `|${paths.sent}|read|`), row('unsent', `|${paths.drafts}|draft|`), row('binned', `|${paths.trash}|read|`), row('junk', `|${paths.spam}|read|`),
  ];
  // Breaks: your own reply, your unsent one, or deleted mail is archived or reported along.
  it.each([['plain', PLAIN], ['Gmail', GMAIL], ['localised', LOCALISED]] as const)('files its received mail, and nothing else (%s)', (_name, paths) => {
    for (const name of ['all', 'search', 'starred', 'label'] as const) {
      const view = mailViewOf({ folders: foldersOf(paths), ...VIEWS[name] });
      expect(idsOf('archive', filed(paths), view)).toEqual(['filed']);
      expect(idsOf('spam', filed(paths), view)).toEqual(['filed']);
    }
  });

  // Breaks: archived mail is "archived" once more (Gmail: everything is in All Mail), or a reason is given that is not true.
  it('leaves archived mail alone, and says so', () => {
    const gmail = mailViewOf({ folders: [...foldersOf(GMAIL), { id: 'all', path: '[Gmail]/Todos', name: 'Todos', specialUse: '\\All' }], ...VIEWS.all });
    for (const [view, tags] of [[viewOf('all'), '|Archive|read|'], [gmail, '|[Gmail]/Todos|read|']] as const) {
      const rows = [row('kept', tags)];
      expect(idsOf('archive', rows, view)).toEqual([]);
      expect(nothingToActOn('archive', view, rows)).toBe('This mail is already archived.');
      expect(idsOf('spam', rows, view)).toEqual(['kept']);
    }
    const junk = [row('junk', '|Spam|')];
    expect(idsOf('spam', junk, viewOf('search'))).toEqual([]);
    expect(nothingToActOn('spam', viewOf('search'), junk)).toBe('This mail is already in Spam.');
    const own = [row('own', '|Sent|read|'), row('unsent', '|Drafts|draft|')];
    expect(nothingToActOn('archive', viewOf('all'), own)).toBe('Nothing was archived: this is mail you sent.');
    expect(nothingToActOn('spam', viewOf('all'), own)).toBe('Nothing was reported as spam: this is mail you sent.');
    expect(nothingToActOn('archive', viewOf('all'), own.slice(1))).toBe('A draft cannot be archived.');
  });

  // Breaks: in one folder the rule changes too, and Archive in Inbox takes mail the user filed long ago.
  it('is not the rule in one folder', () => {
    expect(idsOf('archive', filed(PLAIN), viewOf('inbox'))).toEqual([]);
    expect(idsOf('archive', filed(PLAIN), viewOf('unified'))).toEqual([]);
  });
});

describe('an email open in the reader', () => {
  // THE regression: Delete on an open draft sent the received mail to Trash and
  // kept the draft (toolbar), or took both (key).
  it.each(['drafts', 'all', 'inbox', 'search'] as const)('an open draft is the only thing deleted, moved or copied (%s)', (view) => {
    for (const action of ['delete', 'move', 'copy'] as const) expect(idsOf(action, conversation(PLAIN), viewOf(view), 'draft')).toEqual(['draft']);
    for (const action of ['archive', 'spam', 'notspam'] as const) expect(idsOf(action, conversation(PLAIN), viewOf(view), 'draft')).toEqual([]);
  });

  // Breaks: Delete on a conversation throws away the answer the user has not sent
  // yet, which is not on the screen (row, key, tick and toolbar alike).
  it('deleting a conversation leaves your unsent answer in Drafts', () => {
    for (const view of ['inbox', 'clients', 'sent', 'all', 'search', 'starred', 'unified'] as const) {
      expect(idsOf('delete', conversation(PLAIN), viewOf(view))).not.toContain('draft');
      expect(idsOf('delete', conversation(PLAIN), viewOf(view), 'latest')).not.toContain('draft');
    }
  });

  // Breaks: a row in All Email that is nothing but a draft cannot be deleted.
  it('a row of drafts alone is deleted', () => {
    const drafts = [row('d1', '|Drafts|draft|'), row('d2', '|Drafts|draft|'), row('old', '|Trash|')];
    expect(idsOf('delete', drafts, viewOf('all'))).toEqual(['d1', 'd2']);
  });

  // Breaks: a draft the user already threw away is deleted for good as if it were live.
  it('a draft in Trash follows the Trash rule', () => {
    const rows = [row('received', '|INBOX|'), row('old', '|Trash|draft|')];
    expect(idsOf('delete', rows, viewOf('trash'), 'old')).toEqual(['old']);
    expect(idsOf('delete', rows, viewOf('inbox'), 'received')).toEqual(['received']);
  });

  // Breaks: a mail opened from a notification while Trash, Drafts or Spam is
  // selected behind it cannot be deleted, or deletes a copy already in Trash.
  it.each(['trash', 'drafts'] as const)('mail that is not part of the open %s view follows the general rule', (view) => {
    expect(idsOf('delete', conversation(PLAIN), viewOf(view), 'latest')).toEqual(DELETED);
    expect(idsOf('archive', conversation(PLAIN), viewOf(view), 'latest')).toEqual(RECEIVED_IN_INBOX);
  });
  it('mail with no copy in the open folder follows the general rule', () => {
    const rows = [row('a', '|INBOX|'), row('b', '|INBOX|')];
    for (const view of ['clients', 'sent', 'archive', 'spam'] as const) {
      expect(idsOf('archive', rows, viewOf(view), 'b')).toEqual(['a', 'b']);
      expect(idsOf('move', rows, viewOf(view), 'b')).toEqual(['a', 'b']);
    }
  });

  // Breaks: a cited email beside the chat is judged by the folder open in Mail.
  it('a cited email ignores the folder open behind the chat', () => {
    const view = detachedMailView({ folders, selectedFolderId: 'drafts', searchQuery: 'x' });
    expect(view.kind).toBe('wide');
    expect(idsOf('archive', conversation(PLAIN), view, 'latest')).toEqual(RECEIVED_IN_INBOX);
  });
});

describe('rows that need care', () => {
  // Breaks: mail to yourself cannot be archived, because the one row is also in Sent.
  it('mail you sent to yourself counts as received', () => {
    expect(idsOf('archive', [row('self', '|INBOX|Sent|')])).toEqual(['self']);
    expect(idsOf('archive', [row('self', '|INBOX|Sent|')], viewOf('sent'))).toEqual(['self']);
    expect(idsOf('spam', [row('self', '|INBOX|Sent|')], viewOf('sent'))).toEqual(['self']);
  });

  // Breaks: marking a conversation unread that ends with my own reply marks that
  // reply unread in Sent, on the server as well, and Sent shows unread mail.
  it('Mark as unread takes the newest received message, and my own only when there is no other', () => {
    const rows = [row('asked', '|INBOX|read|'), row('again', '|INBOX|read|'), row('my-reply', '|Sent|read|')];
    expect(idsOf('unread', rows)).toEqual(['again']);
    expect(idsOf('unread', rows, viewOf('sent'))).toEqual(['again']);
    expect(idsOf('unread', rows, viewOf('all'), 'my-reply')).toEqual(['again']);
    expect(idsOf('unread', [row('s1', '|Sent|read|'), row('s2', '|Sent|read|')], viewOf('sent'))).toEqual(['s2']);
    expect(idsOf('unread', [row('self', '|INBOX|Sent|read|')])).toEqual(['self']);
    expect(idsOf('unread', [])).toEqual([]);
    // Rows are in the order main gave them, not always by date.
    expect(idsOf('unread', [{ ...row('new', '|INBOX|'), date: 9 }, { ...row('old', '|INBOX|'), date: 5 }])).toEqual(['new']);
  });

  // Breaks: archiving from the Archive folder files the mail again.
  it('Archive has nothing to archive in the Archive folder', () => {
    expect(idsOf('archive', [row('a', '|Archive|')], viewOf('archive'))).toEqual([]);
    expect(idsOf('spam', [row('a', '|Archive|')], viewOf('archive'))).toEqual(['a']);
  });

  // Breaks: a search of Trash, Spam or Drafts takes the conversation's other mail
  // too; or one started there that looked in all mail does nothing for what it found.
  it.each(['trash', 'spam', 'drafts'] as const)('a search follows the rule of %s only when it looked there', (view) => {
    const inFolder = mailViewOf({ folders, ...VIEWS[view], searchQuery: 'invoice', searchFolderId: view });
    expect(idsOf('delete', conversation(PLAIN), inFolder)).toEqual({ trash: ['deleted'], spam: ['junk'], drafts: ['draft'] }[view]);
    const everywhere = mailViewOf({ folders, ...VIEWS[view], searchQuery: 'invoice', searchFolderId: view, searchRange: { kind: 'mailbox' } });
    expect(idsOf('delete', [row('elsewhere', '|INBOX|')], everywhere)).toEqual(['elsewhere']);
    expect(idsOf('delete', conversation(PLAIN), everywhere)).toEqual(DELETED);
  });

  // Breaks: `in:trash invoice` typed in All Email, Starred or Snoozed: the bar offers
  // "Delete forever", and Delete, Move and Copy then find nothing to act on.
  it.each(['all', 'starred', 'snoozed', 'label', 'unified'] as const)('a search in %s that names a folder follows the rule of that folder', (view) => {
    const naming = (role: keyof Paths) => mailViewOf({
      folders, ...VIEWS[view], searchQuery: 'in:it invoice', searchFolderId: null,
      searchRange: { kind: 'folder', folder: { id: role, path: PLAIN[role], name: PLAIN[role] }, named: [role] },
    } as MailViewState);
    expect(idsOf('delete', conversation(PLAIN), naming('trash'))).toEqual(['deleted']);
    expect(idsOf('move', conversation(PLAIN), naming('trash'))).toEqual(['deleted']);
    expect(idsOf('delete', conversation(PLAIN), naming('drafts'))).toEqual(['draft']);
    // A search that names no folder, or one with no rule of its own, is as before.
    expect(naming('clients').kind).toBe('wide');
    expect(mailViewOf({ folders, ...VIEWS[view], searchQuery: 'invoice', searchFolderId: null }).kind).toBe('wide');
    // Without a search All Inboxes is the INBOX of every account, the others look across folders.
    expect(mailViewOf({ folders, ...VIEWS[view] }).kind).toBe(view === 'unified' ? 'folder' : 'wide');
  });

  // Breaks: Trash says "this is already in Trash" about mail that has left it.
  it('says when nothing chosen in Trash is there any more', () => {
    const rows = [row('back', '|INBOX|')];
    expect(idsOf('delete', rows, viewOf('trash'))).toEqual([]);
    expect(nothingToActOn('delete', viewOf('trash'), rows)).toMatch(/no longer in Trash/);
    expect(nothingToActOn('archive', viewOf('trash'), [row('d', '|Trash|draft|')])).toMatch(/draft cannot be archived/);
  });

  // Breaks: before the folder list has loaded, the standard names mean nothing.
  it('knows the standard folder names without a folder list', () => {
    const rows = [row('live', '|INBOX|'), row('gone', '|Trash|'), row('gone-gmail', '|[Gmail]/Trash|')];
    expect(idsOf('delete', rows, mailViewOf({}))).toEqual(['live']);
    expect(idsOf('restore', rows, mailViewOf({}))).toEqual(['gone', 'gone-gmail']);
  });

  // Breaks: a user folder called "Trash Pandas" is treated as Trash.
  it('reads a folder by its role, never by a word in its name', () => {
    expect(mailViewOf({ folders: [{ id: 'x', path: 'Trash Pandas', name: 'Trash Pandas' }], selectedFolderId: 'x' }).kind).toBe('folder');
  });

  // Breaks: Gmail's All Mail reads as a folder, so archiving there takes every
  // message instead of those in the Inbox.
  it.each([{ path: '[Gmail]/All Mail' }, { path: '[Gmail]/Alle Nachrichten', specialUse: '\\All' }])('%s shows mail of every folder', (all) => {
    const view = mailViewOf({ folders: [...folders, { id: 'all-mail', name: 'All Mail', ...all }], selectedFolderId: 'all-mail' });
    expect(view.kind).toBe('wide');
    expect(idsOf('archive', [row('in', `|INBOX|${all.path}|`), row('filed', `|${all.path}|`)], view)).toEqual(['in']);
  });

  // Breaks: a conversation of drafts, or of Trash copies alone, cannot be starred or read.
  it('acts on what there is when no ordinary message is left', () => {
    expect(idsOf('snooze', [row('d', '|Drafts|draft|')])).toEqual(['d']);
    expect(idsOf('read', [row('t', '|Trash|')])).toEqual(['t']);
    expect(idsOf('move', [row('s', '|Sent|')])).toEqual(['s']);
    expect(idsOf('notspam', [row('a', '|INBOX|'), row('d', '|Drafts|draft|')])).toEqual(['a']);
    expect(idsOf('important', [row('a', '|INBOX|'), row('b', '|INBOX|')])).toEqual(['b']);
    expect(idsOf('unimportant', [row('a', '|INBOX|'), row('b', '|INBOX|')])).toEqual(['a', 'b']);
  });
});

describe('the message a conversation opens on', () => {
  const entry = (view: ViewName, rows = conversation(PLAIN)) => entryEmailId(buildThreads(rows)[0], viewOf(view));

  // Breaks: a row in Drafts opens on the mail it answers, and the next Delete
  // takes that mail; a row in Trash opens on a live message, with the same end.
  it('is one the view lists', () => {
    expect(entry('drafts')).toBe('draft');
    expect(entry('trash')).toBe('deleted');
    expect(entry('spam')).toBe('junk');
  });

  // Breaks: the Inbox opens a conversation on your unsent reply, and Delete
  // then means the reply alone.
  it('is the first unread message, else the latest, and never the draft', () => {
    expect(entry('inbox')).toBe('latest');
    expect(entry('inbox', [row('a', '|INBOX|read|'), row('b', '|INBOX|read|'), row('d', '|Drafts|draft|read|')])).toBe('b');
    expect(entry('drafts', [row('a', '|INBOX|read|')])).toBe('a');
    expect(entry('trash', [row('x', '|Trash|'), row('y', '|Trash|read|')])).toBe('x');
  });
});

describe('what the user is told when there is nothing to do', () => {
  // Breaks: a key that does nothing looks broken, and is pressed again.
  it('names the reason', () => {
    expect(nothingToActOn('delete', viewOf('inbox'))).toMatch(/already in Trash/);
    expect(nothingToActOn('archive', viewOf('archive'))).toMatch(/already archived/);
    expect(nothingToActOn('archive', viewOf('drafts'))).toMatch(/draft cannot be archived/);
    expect(nothingToActOn('archive', viewOf('clients'))).toMatch(/received mail in this folder/);
    expect(nothingToActOn('spam', viewOf('spam'))).toMatch(/already in Spam/);
    expect(nothingToActOn('spam', viewOf('drafts'))).toMatch(/draft cannot be reported/);
    expect(nothingToActOn('spam', viewOf('all'))).toMatch(/only received mail is taken/);
    expect(nothingToActOn('move', viewOf('all'))).toMatch(/no message here/);
  });

  // THE regression: in Sent the sentence said that received mail in the Inbox is
  // taken, and none was, although the conversation had some there.
  it.each([
    ['sent', 'archive', /^Nothing was archived: this is mail you sent\. Archive received mail from the Inbox\.$/], ['sent', 'spam', /^Nothing was reported as spam: this is mail you sent\.$/],
    ['archive', 'spam', /received mail in this folder/], ['trash', 'archive', /draft cannot be archived/],
    ['trash', 'spam', /draft cannot be reported/], ['spam', 'archive', /draft cannot be archived/],
  ] as const)('is true in %s: %s', (view, action, sentence) => {
    // One received message in the Inbox, and in this view only what the action leaves alone.
    const own = { sent: '|Sent|', archive: '|Archive|Sent|', trash: '|Trash|draft|', spam: '|Spam|Drafts|draft|' }[view];
    expect(idsOf(action, [row('received', '|INBOX|'), row('own', own)], viewOf(view))).toEqual([]);
    expect(nothingToActOn(action, viewOf(view))).toMatch(sentence);
  });
});

describe('what an action leaves of a conversation', () => {
  const left = (view: ViewName, rows: EmailRecord[], ...taken: string[]) => leftoversOf(rows, new Set(taken), viewOf(view)).map((r) => r.id);

  // Breaks: the archived conversation stays in the list as a row that is only
  // your own reply.
  it('is hidden once the view has no reason to list it', () => {
    expect(left('inbox', conversation(PLAIN), 'first', 'latest')).toEqual(['filed', 'sent', 'draft', 'deleted', 'junk']);
    expect(left('drafts', conversation(PLAIN), 'draft')).toEqual(['first', 'filed', 'sent', 'latest', 'deleted', 'junk']);
    expect(left('trash', conversation(PLAIN), 'deleted')).toHaveLength(6);
    expect(left('all', conversation(PLAIN), 'first', 'latest')).toHaveLength(5);
    expect(left('search', conversation(PLAIN), 'first', 'latest')).toHaveLength(5);
    // Nothing is left but a copy in Trash, which these views do not show.
    expect(left('all', [row('d', '|Drafts|draft|'), row('t', '|Trash|')], 'd')).toEqual(['t']);
  });

  // THE regression: deleting an unsent reply made its whole conversation vanish
  // from the Inbox until the server answered, and one of two drafts deleted
  // took the other off the screen.
  it('stays while the view still lists the conversation', () => {
    for (const view of ['inbox', 'clients', 'sent', 'all', 'search', 'starred', 'unified'] as const) expect(left(view, conversation(PLAIN), 'draft')).toEqual([]);
    expect(left('drafts', [row('a', '|INBOX|'), row('d1', '|Drafts|draft|'), row('d2', '|Drafts|draft|')], 'd2')).toEqual([]);
    expect(leftoversOf(conversation(PLAIN), new Set(['draft']), mailViewOf({ folders, ...VIEWS.drafts, searchQuery: 'x' }))).toEqual([]);
  });
});
