import { compareThreadRank, type ThreadRank } from '@sarvinbox/core';
import { describe, expect, it } from 'vitest';

import { mergeRankedPage, pageThreadMatches } from '../../../../electron/utils/thread-page';

/**
 * The one list made of the lists of several accounts, page by page.
 *
 * What breaks if this file goes red: a conversation of All Inboxes is missing or
 * listed twice where two pages meet, or a page starts in the wrong place.
 */

const rank = (accountId: string, threadId: string, date: number, score = 0, awaiting = false): ThreadRank => ({ accountId, threadId, date, score, awaiting });
/** Made-up lists with many equal dates, scores and thread ids, the same on every run. */
const lists = (accounts: number, each: number, priorityFirst: boolean) => {
  let seed = 7;
  const next = (below: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % below; };
  return Array.from({ length: accounts }, (_, account) =>
    Array.from({ length: next(each) + 1 }, (_row, i) => rank(`a${account}`, `t${i}`, next(6), next(3), next(4) === 0))
      .sort((a, b) => compareThreadRank(a, b, priorityFirst)));
};

describe('pages over several accounts', () => {
  // Breaks: mail with the same date (a newsletter sent to every account) is lost
  // or shown twice at the end of a page, in one of the two orders.
  it.each([false, true])('put together are every conversation once, in order (priority order %s)', (priorityFirst) => {
    for (const accounts of [1, 2, 3, 10]) {
      const each = lists(accounts, 40, priorityFirst);
      const whole = each.flat().sort((a, b) => compareThreadRank(a, b, priorityFirst));
      for (const limit of [1, 7, 25]) {
        const pages: ThreadRank[] = [];
        for (let offset = 0; offset < whole.length; offset += limit) {
          // Main asks each account for its first `offset + limit` only.
          const page = mergeRankedPage(each.map((list) => list.slice(0, offset + limit)), { limit, offset, priorityFirst });
          expect(page.length).toBe(Math.min(limit, whole.length - offset));
          pages.push(...page);
        }
        expect(pages).toEqual(whole);
      }
    }
  });

  // Breaks: the newest-first order is taken for the priority order when no order
  // is asked for, or a page past the end is an error.
  it('are newest first unless told otherwise, and end where the mail ends', () => {
    const each = [[rank('a', 'new', 9, 0), rank('a', 'old', 1, 99)], [], [rank('b', 'mid', 5, 50)]];
    expect(mergeRankedPage(each, { limit: 9, offset: 0 }).map((row) => row.threadId)).toEqual(['new', 'mid', 'old']);
    expect(mergeRankedPage(each, { limit: 9, offset: 3 })).toEqual([]);
    expect(mergeRankedPage([], { limit: 9, offset: 0 })).toEqual([]);
  });
});

describe('pages of what a search or a category found', () => {
  // Breaks: a conversation is cut in two by the end of a page; the same thread id
  // in two accounts becomes one row; or a message without a date or a
  // conversation (older databases have some) is lost.
  it('hold whole conversations, newest first', () => {
    const found = [
      { id: 'm1', threadId: 't', accountId: 'a', date: 5 }, { id: 'm2', threadId: 't', accountId: 'b', date: 7 },
      { id: 'm3', threadId: 't', accountId: 'a', date: 8 }, { id: 'm4', threadId: null, accountId: 'a' }, { id: 'm5', date: 6 },
      { id: 'm3', threadId: 't', accountId: 'a', date: 8 }, { id: 'm6', threadId: 't', accountId: 'a', date: 8 }, { id: 'm7', threadId: 't', accountId: 'a' },
    ];
    expect(pageThreadMatches(found, 1, 0).map((row) => row.id)).toEqual(['m6', 'm3', 'm3', 'm1', 'm7']);
    expect(pageThreadMatches(found, 2, 1).map((row) => row.id)).toEqual(['m2', 'm5']);
    expect(pageThreadMatches(found, 5, 3).map((row) => row.id)).toEqual(['m4']);
  });

  // Breaks: in a category tab of All Inboxes, mail that came back from a snooze
  // is not where its own account's tab shows it; or a search moves old mail up.
  it('places mail back from a snooze by that moment in a list, and by its own date in a search', () => {
    const found = [{ id: 'old', accountId: 'a', date: 1, returnedAt: 9 }, { id: 'new', accountId: 'b', date: 5 }];
    expect(pageThreadMatches(found, 1, 0, { listed: true }).map((row) => row.id)).toEqual(['old']);
    expect(pageThreadMatches(found, 1, 0).map((row) => row.id)).toEqual(['new']);
  });
});
