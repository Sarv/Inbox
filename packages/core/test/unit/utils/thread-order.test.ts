// The one order of a mail list. The database cuts pages by it, the main process
// merges accounts by it and the window shows rows by it: if any rule here
// changes on one side only, rows look shuffled and new mail hides on page 2.
import { describe, expect, it } from 'vitest';

import {
  AWAITING_SCORE_SECONDS,
  awaitingScoreSince,
  belongsToSection,
  compareThreadRank,
  isAwaitingScore,
  isSectionFlag,
  isShadowedIn,
  newestThreadMessage,
  sectionMembership,
  threadRankOf,
  unreadInList,
  unreadStateOf,
  type SectionFlag,
  type ThreadOrderMessage,
  type ThreadRank,
} from '../../../src/utils/thread-order';

const NOW = 1_766_000_000;
const SINCE = NOW - AWAITING_SCORE_SECONDS;

const message = (over: Partial<ThreadOrderMessage> = {}): ThreadOrderMessage => ({
  id: 'm1', threadId: 't1', tags: '|INBOX|', date: NOW, priorityScore: null, aiProcessedAt: null, ...over,
});

const rank = (over: Partial<ThreadRank> = {}): ThreadRank => ({
  threadId: 't1', accountId: '', date: NOW, score: 0, awaiting: false, ...over,
});

const order = (ranks: ThreadRank[], priorityFirst: boolean): string[] =>
  [...ranks].sort((a, b) => compareThreadRank(a, b, priorityFirst)).map((r) => `${r.accountId}${r.threadId}`);

describe('mail waiting for its AI score', () => {
  // Breaks: old mail the AI never scored stands above important mail for good.
  it('is only waiting for a day', () => {
    expect(awaitingScoreSince(NOW * 1000)).toBe(SINCE);
    expect(isAwaitingScore(message(), SINCE)).toBe(true);
    expect(isAwaitingScore(message({ date: SINCE }), SINCE)).toBe(false);
  });

  // Breaks: mail no score is coming for (the user's own reply, a draft, read or
  // thrown-away mail, mail the AI was told to skip) is held at the top all day.
  it.each([
    ['scored', { priorityScore: 0 }],
    ['handled by the AI without a score', { aiProcessedAt: NOW }],
    ['read', { tags: '|INBOX|read|' }],
    ['read, known by its flags only', { tags: undefined, flags: ['\\Seen'] }],
    ['a draft', { tags: '|Drafts|draft|' }],
    ['in Trash', { tags: '|Trash|' }],
    ['marked deleted', { tags: '|INBOX|deleted|' }],
    ['sent by the user', { tags: '|Sent|' }],
  ] as Array<[string, Partial<ThreadOrderMessage>]>)('is not mail that is %s', (_what, over) => {
    expect(isAwaitingScore(message(over), SINCE)).toBe(false);
  });

  it('takes a row without tags or flags as unread', () => {
    expect(isAwaitingScore(message({ tags: undefined, flags: undefined }), SINCE)).toBe(true);
  });
});

describe('the rank of a conversation', () => {
  // Breaks: a row shows one time and is placed by another.
  it('takes the newest date and the highest score of all its messages', () => {
    expect(threadRankOf([
      message({ id: 'a', date: NOW - 50, priorityScore: 80 }),
      message({ id: 'b', date: NOW, tags: '|Sent|read|' }),
      message({ id: 'c', date: NOW - 90, priorityScore: 20 }),
    ], SINCE)).toEqual({ threadId: 't1', accountId: '', date: NOW, score: 80, awaiting: false });
  });

  // Breaks: rows of an email with no conversation id collapse into one.
  it('falls back to the message id and keeps the account', () => {
    expect(threadRankOf([message({ id: 'x', threadId: null, accountId: 'acct-b' })], SINCE))
      .toMatchObject({ threadId: 'x', accountId: 'acct-b', awaiting: true });
  });

  // Breaks: an AI-drafted reply hides that the mail under it is new.
  it('asks the newest message that is not a draft whether the score is still coming', () => {
    const mail = message({ id: 'mail', date: NOW - 10 });
    const draft = message({ id: 'draft', date: NOW, tags: '|Drafts|draft|read|' });
    expect(newestThreadMessage([draft, mail])).toBe(mail);
    expect(newestThreadMessage([draft])).toBe(draft);
    expect(threadRankOf([draft, mail], SINCE).awaiting).toBe(true);
    // An older message still waiting does not count once a newer one is read.
    expect(threadRankOf([message({ id: 'read', tags: '|INBOX|read|' }), mail], SINCE).awaiting).toBe(false);
  });
});

describe('the order', () => {
  // The user's report: All Inboxes showed 16:08, 12:10, 15:26 while a 17:39
  // message sat below them. These are those four mails.
  const reported = [
    rank({ threadId: '1210', date: 1210, score: 75 }),
    rank({ threadId: '1739', date: 1739, score: 15 }),
    rank({ threadId: '1526', date: 1526, score: 60 }),
    rank({ threadId: '1608', date: 1608, score: 90 }),
  ];

  // Breaks: scores reorder a list the user never asked to have reordered.
  it('is newest first unless priority order was chosen', () => {
    expect(order(reported, false)).toEqual(['1739', '1608', '1526', '1210']);
    expect(order(reported, true)).toEqual(['1608', '1210', '1526', '1739']);
  });

  // Breaks: new mail is buried under scored mail until the AI has read it.
  it('puts mail waiting for its score first in priority order only', () => {
    const waiting = rank({ threadId: 'new', date: 1, awaiting: true });
    expect(order([...reported, waiting], true)[0]).toBe('new');
    expect(order([waiting, ...reported], true)[0]).toBe('new');
    expect(order([...reported, waiting], false)[4]).toBe('new');
  });

  // Breaks: two conversations with the same time swap places between two reads,
  // so one is shown on both pages and the other on neither.
  it('breaks ties by conversation, then account, whatever order the rows came in', () => {
    const tied = [
      rank({ threadId: 'a', accountId: 'work-' }), rank({ threadId: 'b', accountId: 'home-' }),
      rank({ threadId: 'b', accountId: 'work-' }), rank({ threadId: 'a', accountId: 'home-' }),
    ];
    const expected = ['work-b', 'home-b', 'work-a', 'home-a'];
    for (const priorityFirst of [false, true]) {
      expect(order(tied, priorityFirst)).toEqual(expected);
      expect(order([...tied].reverse(), priorityFirst)).toEqual(expected);
    }
    expect(compareThreadRank(tied[0], tied[0], false)).toBe(0);
  });
});

describe('which section a conversation belongs to', () => {
  const FLAGS: SectionFlag[] = ['important_unread', 'starred', 'important', 'unread'];
  /** Every combination of flags a conversation can have. */
  const conversations = Array.from({ length: 16 }, (_, bits) => new Set(FLAGS.filter((_f, i) => bits & (1 << i))));

  // Breaks: a conversation shows twice in the inbox, or in no section at all.
  it.each([
    [['important_unread', 'starred', 'everything_else']],
    [['important', 'everything_else']],
    [['unread', 'everything_else']],
    // What Settings → Inbox lets a user build:
    [['starred', 'everything_else']],
    [['unread', 'starred', 'everything_else']],
    [['starred', 'important', 'unread', 'everything_else']],
    [['everything_else', 'important_unread', 'unread']],
    [['none', 'unread', 'none', 'everything_else']],
  ])('is exactly one of %j', (sections) => {
    for (const flags of conversations) {
      const holders = sections.filter((section) => {
        const membership = sectionMembership(section, sections);
        return !!membership && belongsToSection(membership, (flag) => flags.has(flag));
      });
      expect(holders).toHaveLength(1);
    }
  });

  // Breaks: a section moves mail out of the section above it.
  it('is the first one it fits', () => {
    const sections = ['unread', 'starred', 'everything_else'];
    expect(sectionMembership('unread', sections)).toEqual({ has: 'unread', without: [] });
    expect(sectionMembership('starred', sections)).toEqual({ has: 'starred', without: ['unread'] });
    expect(sectionMembership('everything_else', sections)).toEqual({ has: null, without: ['unread', 'starred'] });
  });

  // Breaks: a caller that names one section only gets another set of mail than before.
  it('keeps the fixed meaning of a section asked for on its own', () => {
    expect(sectionMembership('starred')).toEqual({ has: 'starred', without: ['important_unread'] });
    expect(sectionMembership('everything_else', null)).toEqual({ has: null, without: ['important_unread', 'starred'] });
    expect(sectionMembership('not_important', ['important', 'everything_else'])).toEqual({ has: null, without: ['important'] });
    expect(sectionMembership('all', ['unread'])).toEqual({ has: null, without: [] });
  });

  // Breaks: a name that is no section dumps the whole folder into the list.
  it('lists nothing for a name that is no section', () => {
    expect(sectionMembership('made_up')).toBeNull();
    expect(sectionMembership('constructor')).toBeNull();
    expect(sectionMembership('none', ['none', 'unread'])).toBeNull();
    expect(isSectionFlag('unread')).toBe(true);
    expect(isSectionFlag('everything_else')).toBe(false);
  });
});

describe('what is unread in a list', () => {
  const tagged = (...tags: string[]) => tags.map((names) => ({ tags: `|${names}|` }));

  // Breaks: the INBOX row of a conversation with an unread ARCHIVED copy leaves
  // the section the database read it into, and both sections count wrong.
  it('is asked only of the copies the folder lists', () => {
    const archivedCopy = tagged('INBOX|important|read', 'Archive|important');
    expect(unreadInList(archivedCopy, 'INBOX')).toEqual({ unread: false, importantUnread: false });
    expect(unreadInList(archivedCopy, 'Archive')).toEqual({ unread: true, importantUnread: true });
    // All Email lists both.
    expect(unreadInList(archivedCopy, null)).toEqual({ unread: true, importantUnread: true });
    // In Trash or Sent as well: not INBOX mail any more, and in no other list either.
    expect(unreadInList(tagged('INBOX|Trash', 'Sent'), 'INBOX')).toEqual({ unread: false, importantUnread: false });
    expect(unreadInList(tagged('INBOX|Trash', 'Sent'), null)).toEqual({ unread: false, importantUnread: false });
    expect(unreadInList(tagged('Trash'), 'Trash')).toEqual({ unread: true, importantUnread: false });
  });

  // Breaks: a read important message and an unread ordinary one under it are
  // called "Important and unread" in the window and not in the database.
  it('asks ONE message whether it is important and unread', () => {
    expect(unreadInList(tagged('INBOX|important|read', 'INBOX'), 'INBOX')).toEqual({ unread: true, importantUnread: false });
    expect(unreadInList(tagged('INBOX|read', 'INBOX|important'), 'INBOX')).toEqual({ unread: true, importantUnread: true });
    // Marked deleted, waiting to be expunged: not unread, as in every count.
    expect(unreadStateOf((tag) => tag === 'deleted')).toEqual({ unread: false, importantUnread: false });
  });

  // Breaks: an account whose server spells it "Inbox" shows its unread mail under "Everything else".
  it('knows the INBOX in any case, and other folders only as spelled', () => {
    expect(unreadInList(tagged('Inbox'), 'INBOX').unread).toBe(true);
    expect(unreadInList(tagged('clients'), 'Clients').unread).toBe(false);
  });

  // Breaks: a conversation whose only unread mail is snoozed is moved to the
  // Unread section in the window, where the database does not have it.
  it('leaves out mail that is snoozed, except in Trash and Spam', () => {
    const snoozed = (tags: string) => [{ tags: `|${tags}|snoozed|`, snoozeUntil: NOW }];
    expect(unreadInList(snoozed('INBOX'), 'INBOX').unread).toBe(false);
    expect(unreadInList(snoozed('INBOX'), null).unread).toBe(false);
    expect(unreadInList([...snoozed('INBOX'), ...tagged('INBOX')], 'INBOX').unread).toBe(true);
    expect(unreadInList(snoozed('Trash'), 'Trash').unread).toBe(true);
    expect(unreadInList(snoozed('Papierkorb'), 'Papierkorb', { draftPaths: [], sentPaths: [], trashPaths: ['Papierkorb'] }).unread).toBe(true);
  });

  // Breaks: a row that just arrived without tags is placed as read mail.
  it('takes a row without tags as listed, and reads its flags', () => {
    expect(unreadInList([{ tags: null, flags: ['\\Seen'], isImportant: true }], 'INBOX')).toEqual({ unread: false, importantUnread: false });
    expect(unreadInList([{ tags: '', isImportant: true }], 'INBOX')).toEqual({ unread: true, importantUnread: true });
    expect(unreadInList([], 'INBOX')).toEqual({ unread: false, importantUnread: false });
  });

  it('a copy is hidden by ANOTHER special folder, never by the folder that is listed', () => {
    const has = (tag: string) => ['INBOX', 'Trash'].includes(tag);
    expect(isShadowedIn(has, 'INBOX')).toBe(true);
    expect(isShadowedIn(has, 'Trash')).toBe(false);
    expect(isShadowedIn(has, null)).toBe(true);
  });
});
