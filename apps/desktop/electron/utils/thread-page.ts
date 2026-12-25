import { compareThreadRank, listDateOf, type ThreadRank } from '@sarvinbox/core';

/** Merge account-local thread pages without splitting a conversation at a page
 *  boundary. Newest conversation first: the order search and the category lists
 *  are shown in, whatever "Sort by" says. `listed`: a list, where mail that came
 *  back from a snooze stands at that moment, not a search. */
export function pageThreadMatches<T extends { id: string; threadId?: string | null; accountId?: string | null; date?: number; returnedAt?: number | null }>(
  matches: T[],
  limit: number,
  offset: number,
  { listed = false }: { listed?: boolean } = {},
): T[] {
  const dateOf = (row: T): number => (listed ? listDateOf({ date: row.date ?? 0, returnedAt: row.returnedAt }) : row.date ?? 0);
  const threads = new Map<string, { rank: ThreadRank; rows: T[] }>();
  for (const row of matches) {
    const threadId = row.threadId || row.id;
    const accountId = row.accountId ?? '';
    const key = JSON.stringify([accountId, threadId]);
    const existing = threads.get(key);
    if (existing) {
      existing.rows.push(row);
      existing.rank.date = Math.max(existing.rank.date, dateOf(row));
    } else {
      threads.set(key, { rank: { threadId, accountId, date: dateOf(row), score: 0, awaiting: false }, rows: [row] });
    }
  }
  return [...threads.values()]
    .sort((a, b) => compareThreadRank(a.rank, b.rank, false))
    .slice(offset, offset + limit)
    .flatMap(thread => thread.rows.sort((a, b) => (b.date ?? 0) - (a.date ?? 0) || (a.id === b.id ? 0 : a.id < b.id ? 1 : -1)));
}

/**
 * One page of the lists of several accounts as one list. Each list is already
 * in the order of the page (`compareThreadRank`) and holds at least its first
 * `offset + limit` conversations, so taking the next one from whichever list has
 * it neither skips nor repeats a conversation where two pages meet. Only the
 * places are merged: the page's messages are read afterwards.
 */
export function mergeRankedPage(
  lists: ReadonlyArray<readonly ThreadRank[]>,
  page: { limit: number; offset: number; priorityFirst?: boolean },
): ThreadRank[] {
  const next = lists.map(() => 0);
  const merged: ThreadRank[] = [];
  for (let position = 0; position < page.offset + page.limit; position += 1) {
    let from = -1;
    for (let list = 0; list < lists.length; list += 1) {
      const candidate = lists[list][next[list]];
      if (!candidate) continue;
      if (from < 0 || compareThreadRank(candidate, lists[from][next[from]], !!page.priorityFirst) < 0) from = list;
    }
    if (from < 0) break;
    if (position >= page.offset) merged.push(lists[from][next[from]]);
    next[from] += 1;
  }
  return merged;
}
