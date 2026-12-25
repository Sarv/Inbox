import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { ownAndColleagues } from '../../../../electron/services/colleagues';
import { blockSender, OWN_ADDRESS_NOT_BLOCKED_MESSAGE, ownMailAmong, reportedSenders, settleSenders } from '../../../../electron/services/spam-verdict-actions';
import { TEST_ACCOUNT_FOLDERS } from '../../../helpers/account-storage';
import { emailRecord } from '../../../helpers/email-fixtures';

// Whom "Report spam" is about. THE regression: everybody in the conversation
// was blocked, so the user's own address and their colleagues' went on the
// blocked list and their next mail was filed in Spam.

const own = new Set(['me@company.test', 'me@gmail.com']);
const FAILED = JSON.stringify({ spf: 'fail', dkim: 'fail', dmarc: 'fail' });
const mail = (id: string, fromAddress: string | null, date: number, over: Record<string, unknown> = {}) =>
  emailRecord({ id, threadId: 't', fromAddress: fromAddress as string, date, folderId: 'f-inbox', tags: '|INBOX|', ...over });
const blocked = (emails: ReturnType<typeof mail>[], addresses: Set<string> | null = own) => reportedSenders(emails, addresses).map((e) => e.fromAddress);

describe('who is who', () => {
  // Breaks: a colleague is taken for an outsider, or everybody at gmail.com for a colleague.
  it('knows the user, a colleague at the company domain, and nobody by a public domain', () => {
    const { isOwn, isColleague } = ownAndColleagues([' Me@Company.test ', 'me@gmail.com', '']);
    expect([isOwn('ME@company.test'), isOwn('x@company.test'), isOwn(null)]).toEqual([true, false, false]);
    expect([isColleague('x@COMPANY.test'), isColleague('me@company.test'), isColleague('friend@gmail.com'), isColleague('x@evil-company.test'), isColleague(null), isColleague('no-at')])
      .toEqual([true, false, false, false, false, false]);
  });
});

describe('the sender a report blocks', () => {
  it('is the outsider who wrote first: never the user, a colleague, or the others who answered', () => {
    expect(blocked([
      mail('3', 'victim@elsewhere.test', 300), mail('1', 'offer@scam.test', 100),
      mail('2', 'me@company.test', 200), mail('4', 'boss@company.test', 50),
    ])).toEqual(['offer@scam.test']);
  });

  // Breaks: three different newsletters ticked and reported: only one is blocked.
  it('is one per conversation, and one entry for the same sender twice', () => {
    expect(blocked([
      mail('1', 'a@x.test', 100, { threadId: 't1' }), mail('2', 'b@x.test', 100, { threadId: 't2' }),
      mail('3', 'A@x.test', 100, { threadId: 't3' }), mail('4', 'c@x.test', 100, { threadId: null }),
    ]).map((a) => a!.toLowerCase()).sort()).toEqual(['a@x.test', 'b@x.test', 'c@x.test']);
  });

  // Breaks: a colleague's real newsletter cannot be blocked at all, or a scam
  // that forges a colleague's address blocks the colleague.
  it('is a colleague only when the mail is theirs alone and really from them', () => {
    expect(blocked([mail('1', 'hr@company.test', 100)])).toEqual(['hr@company.test']);
    expect(blocked([mail('1', 'hr@company.test', 100, { authStatus: FAILED })])).toEqual([]);
  });

  it('is nobody for the user\'s own mail or mail without a sender', () => {
    expect(blocked([mail('1', 'me@company.test', 100), mail('2', null, 100)])).toEqual([]);
  });
});

describe('the user\'s own mail in a report', () => {
  const folders = [...TEST_ACCOUNT_FOLDERS];
  const ids = (emails: ReturnType<typeof mail>[], addresses: Set<string> | null = own) => [...ownMailAmong(emails, folders, addresses)].sort();

  // Breaks: the user's reply or draft is moved to Spam, here and on the server.
  it('is what is in Sent or Drafts, whatever its address, and a copy to self beside other mail', () => {
    expect(ids([
      mail('sent', 'alias@other.test', 1, { folderId: 'f-sent', tags: '|Sent|' }), mail('draft', 'me@company.test', 1, { folderId: 'f-drafts', tags: '|INBOX.Drafts|' }),
      mail('copy', 'me@company.test', 1), mail('scam', 'offer@scam.test', 1),
    ])).toEqual(['copy', 'draft', 'sent']);
    // Also when the own addresses cannot be read: the folder says enough.
    expect(ids([mail('sent', 'me@company.test', 1, { folderId: 'f-sent', tags: '|Sent|' }), mail('scam', 'offer@scam.test', 1)], null)).toEqual(['sent']);
  });

  // Breaks: a scam "from yourself" cannot be reported.
  it('is not a message that only claims to be from the user', () => {
    expect(ids([mail('forged', 'me@company.test', 1)])).toEqual([]);
    expect(ids([mail('forged', 'me@company.test', 1, { authStatus: FAILED }), mail('scam', 'offer@scam.test', 1)])).toEqual([]);
  });
});

describe('writing the lists', () => {
  const storage = () => {
    const calls: string[] = [];
    return {
      calls,
      addSpammer: vi.fn(async (s: { email: string }) => { calls.push(`block ${s.email}`); }),
      removeSpammer: vi.fn(async (a: string) => { calls.push(`unblock ${a}`); }),
      untrustSender: vi.fn(async (a: string) => { calls.push(`untrust ${a}`); }),
    };
  };
  const deps = (store: ReturnType<typeof storage>, ownAddresses: () => ReadonlySet<string> = () => own, report = vi.fn()) =>
    ({ storage: store as never, queue: null, ownAddresses, report });

  // Breaks: the sender is blocked but still trusted, and trust wins on arrival.
  it('ends the trust before it blocks, and never blocks the user', async () => {
    const store = storage();
    await blockSender(store as never, { email: 'x@y.test' }, own);
    expect(store.calls).toEqual(['untrust x@y.test', 'block x@y.test']);
    await expect(blockSender(store as never, { email: ' ME@company.test' }, own)).rejects.toThrow(OWN_ADDRESS_NOT_BLOCKED_MESSAGE);
    expect(store.calls).toHaveLength(2);
  });

  // Breaks: a locked registry reads as "no own addresses" and blocks the user.
  it('blocks and reports nobody while the own addresses cannot be read, but ends the trust', async () => {
    const store = storage();
    const report = vi.fn();
    await settleSenders(deps(store, () => { throw new Error('locked'); }, report), [mail('1', 'offer@scam.test', 1)], 'spam');
    expect(store.calls).toEqual(['untrust offer@scam.test']);
    expect(report).not.toHaveBeenCalled();
  });

  // Breaks: one sender's failed write stops the others, or fails the whole report.
  it('goes on with the next sender when one write fails', async () => {
    const store = storage();
    store.addSpammer.mockRejectedValueOnce(new Error('busy'));
    await settleSenders(deps(store), [mail('1', 'a@x.test', 1, { threadId: 't1' }), mail('2', 'b@x.test', 1, { threadId: 't2' })], 'spam');
    expect(store.calls).toContain('block b@x.test');
  });

  // Breaks: "Not spam" leaves the sender blocked, so their next mail is filed again.
  it('unblocks every sender of mail that is not spam', async () => {
    const store = storage();
    await settleSenders(deps(store), [mail('1', 'a@x.test', 1), mail('2', 'b@x.test', 2), mail('3', 'a@x.test', 3)], 'ham');
    expect(store.calls.sort()).toEqual(['unblock a@x.test', 'unblock b@x.test']);
  });
});

// THE regression: a mail that only claimed to be from a person the user writes
// with was reported, their address went on the blocked list, and their next
// real mail was filed in Spam without a word.
describe('a forged mail of somebody the user knows', () => {
  const PASSED = JSON.stringify({ spf: 'pass', dkim: 'pass', dmarc: 'pass' });
  const RAHUL = 'rahul@partner.test';
  const FRIEND = 'friend@home.test';
  type Stats = { sentToCount: number; repliedCount: number; isVip: boolean };
  const nobody: Stats = { sentToCount: 0, repliedCount: 0, isVip: false };
  const setup = (known: { stats?: Partial<Stats>; trusted?: boolean } | 'unreadable', stored: ReturnType<typeof mail>[] | 'unreadable' = []) => {
    const calls: string[] = [];
    const reports: unknown[] = [];
    const storage = {
      addSpammer: async (s: { email: string }) => { calls.push(`block ${s.email}`); },
      removeSpammer: async (a: string) => { calls.push(`unblock ${a}`); },
      untrustSender: async (a: string) => { calls.push(`untrust ${a}`); },
      getSenderStats: async (a: string) => {
        if (known === 'unreadable') throw new Error('sentinel text');
        return a === RAHUL || a === FRIEND ? { ...nobody, ...known.stats } : null;
      },
      isTrustedSender: async (a: string) => a === RAHUL && known !== 'unreadable' && known.trusted === true,
      getSpammers: async () => [],
      getFolders: async () => [...TEST_ACCOUNT_FOLDERS],
      getEmail: async (id: string) => (stored === 'unreadable' ? null : stored.find((row) => row.id === id) ?? null),
      getThreadLightRowsSync: () => { if (stored === 'unreadable') throw new Error('locked'); return stored; },
    };
    const deps = { storage: storage as never, ownAddresses: () => own as ReadonlySet<string>, report: (r: unknown) => { reports.push(r); } };
    return { calls, reports, deps };
  };
  const forged = (id = 'forged', over: Record<string, unknown> = {}) => mail(id, RAHUL, 100, { authStatus: FAILED, ...over });
  const genuine = (id = 'genuine', over: Record<string, unknown> = {}) => mail(id, RAHUL, 50, { authStatus: PASSED, ...over });
  const WAYS = [['one message', false], ['a whole conversation', true]] as const;

  for (const [way, wholeConversations] of WAYS) {
    // Breaks: the real person is blocked, loses their trust, or has their domain reported.
    it.each([
      ['wrote to', { stats: { sentToCount: 1 } }], ['answered', { stats: { repliedCount: 1 } }],
      ['follows as a VIP', { stats: { isVip: true } }], ['trusts', { trusted: true }],
    ])(`leaves alone a person the user %s (${way})`, async (_how, known) => {
      const { calls, reports, deps } = setup(known);
      await settleSenders(deps, [forged()], 'spam', undefined, { wholeConversations });
      expect(calls).toEqual([]);
      expect(reports).toEqual([]);
    });

    // Breaks: the protection gets looser: a stranger's failed mail, or a real mail
    // the user reports, blocks nobody any more.
    it(`still blocks a stranger who failed, and a known sender whose real mail was reported (${way})`, async () => {
      const { calls, reports, deps } = setup({ stats: { sentToCount: 3 } });
      await settleSenders(deps, [mail('s', 'offer@scam.test', 1, { threadId: 's', authStatus: FAILED }), genuine()], 'spam', undefined, { wholeConversations });
      expect(calls).toEqual(['untrust offer@scam.test', 'block offer@scam.test', `untrust ${RAHUL}`, `block ${RAHUL}`]);
      expect(reports).toHaveLength(2);
    });

    // Breaks: a mail that carries no verdict at all counts as a forgery, and reporting it blocks nobody.
    it(`blocks a known sender whose mail says nothing about its authentication (${way})`, async () => {
      const { calls, deps } = setup({ trusted: true });
      await settleSenders(deps, [mail('x', RAHUL, 1, { authStatus: null })], 'spam', undefined, { wholeConversations });
      expect(calls).toContain(`block ${RAHUL}`);
    });

    // Breaks: a locked database reads as "a stranger", and the real person is blocked.
    it(`blocks nobody for a forgery while the known people cannot be read (${way})`, async () => {
      const { calls, reports, deps } = setup('unreadable');
      await settleSenders(deps, [forged()], 'spam', undefined, { wholeConversations });
      expect(calls).toEqual([]);
      expect(reports).toEqual([]);
    });

    // Breaks: a forgery hung into a real conversation takes the person down with it,
    // or whoever only answered it is blocked in their place.
    it(`counts for the conversation it is in, and moves the block to nobody else (${way})`, async () => {
      const { calls, deps } = setup({ stats: { sentToCount: 1 } });
      await settleSenders(deps, [genuine(), forged(), mail('v', 'victim@elsewhere.test', 200, { authStatus: PASSED })], 'spam', undefined, { wholeConversations });
      expect(calls).toEqual([]);
      // Real mail of theirs reported in another conversation is judged by itself.
      await settleSenders(deps, [genuine('other', { threadId: 't2' }), forged()], 'spam', undefined, { wholeConversations });
      expect(calls).toEqual([`untrust ${RAHUL}`, `block ${RAHUL}`]);
    });

    // Breaks: "Not spam" leaves a sender blocked whom an earlier version blocked for the forgery.
    it(`"Not spam" on it still takes a block back (${way})`, async () => {
      const { calls, deps } = setup({ stats: { sentToCount: 1 } });
      await settleSenders(deps, [forged('f', { spamUserVerdict: 'spam' })], 'ham', undefined, { wholeConversations });
      expect(calls).toEqual([`unblock ${RAHUL}`]);
    });
  }

  // Breaks: nobody is blocked, but the forged person's trust ends all the same:
  // the doubtful path of a conversation ends it for whoever the mail names.
  it('keeps their trust when it is doubtful who started the conversation, or the conversation or the own addresses cannot be read', async () => {
    for (const startedBy of [RAHUL, FRIEND]) {
      const answered = setup({ stats: { sentToCount: 1 }, trusted: true }, [mail('start', startedBy, 1, { folderId: 'f-archive' })]);
      await settleSenders(answered.deps, [forged()], 'spam', undefined, { wholeConversations: true });
      expect(answered.calls).toEqual([]);
    }

    const unread = setup({ trusted: true }, 'unreadable');
    await settleSenders(unread.deps, [forged()], 'spam', undefined, { wholeConversations: true });
    expect(unread.calls).toEqual([]);

    const locked = setup({ trusted: true });
    await settleSenders({ ...locked.deps, ownAddresses: () => { throw new Error('locked'); } }, [forged()], 'spam');
    expect(locked.calls).toEqual([]);
  });

  // Breaks: the doubt about one conversation stops ending the trust of a sender whose own real mail was reported.
  it('still ends the trust of a sender whose real mail was reported in a doubtful conversation', async () => {
    const started = mail('start', RAHUL, 1, { folderId: 'f-archive' });
    const { calls, deps } = setup({ stats: { sentToCount: 1 } }, [started]);
    await settleSenders(deps, [mail('x', 'shop@news.test', 100, { authStatus: PASSED })], 'spam', undefined, { wholeConversations: true });
    expect(calls).toEqual(['untrust shop@news.test']);
  });

  // Breaks: the log of a release names the person whose address was forged.
  it('logs neither the address nor the error text when the known people cannot be read', async () => {
    const { deps } = setup('unreadable');
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      await settleSenders(deps, [forged()], 'spam');
      expect(logs.containing('the sender of forged is known could not be read')).toHaveLength(1);
      expect([...logs.containing('rahul'), ...logs.containing('sentinel')]).toEqual([]);
    } finally {
      logs.stop();
    }
  });
});
