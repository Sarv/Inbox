/**
 * All Inboxes, read the way each account's own Inbox is read.
 *
 * A section of All Inboxes is the same section of every account, merged. Each
 * account pages and counts it with the very queries its Inbox uses
 * (`getSectionRanks`, `getSectionCounts`) and the merge keeps their order
 * (`compareThreadRank`), so the two views cannot disagree about what a section
 * holds or which mail comes first. Only the scope differs.
 *
 * One account at a time, giving the main thread back in between, and only the
 * merged page's messages are read: a page deep in ten mailboxes costs its own
 * rows, not everything above it.
 *
 * An account that cannot be read is reported, never answered as an empty one:
 * "no mail" and "could not look" are different facts.
 */
import {
  accountLogLabel, createLogger, failureCause, findInboxFolder, yieldToEventLoop,
  type EmailRecord, type FolderRecord, type SearchQuery, type ThreadRank, type ViewFilter,
} from '@sarvinbox/core';

import { mergeRankedPage, pageThreadMatches } from '../utils/thread-page';

import { ensureAccountRuntime } from './accounts-runtime';

const logger = createLogger('unified-inbox');

type AccountStorage = NonNullable<NonNullable<Awaited<ReturnType<typeof ensureAccountRuntime>>>['storage']>;

/** The most conversations one page may ask for: what a window can show, whatever it asks. */
const MAX_PAGE = 500;

/** The page of a request, within what one may ask for. */
const pageOf = (request: { limit?: number; offset?: number }) => ({
  limit: Math.max(1, Math.min(request.limit ?? 100, MAX_PAGE)),
  offset: Math.max(0, request.offset ?? 0),
});

/** What the accounts answered, and which could not be read at all. */
interface PerAccount<T> {
  answers: Map<string, T>;
  failedAccountIds: string[];
}

/** Ask every account in turn. One that answers `undefined` has no answer and no failure. */
async function eachAccount<T>(
  accountIds: readonly string[],
  what: string,
  read: (storage: AccountStorage, accountId: string) => Promise<T | undefined>,
): Promise<PerAccount<T>> {
  const answers = new Map<string, T>();
  const failedAccountIds: string[] = [];
  for (const accountId of new Set(accountIds)) {
    try {
      const storage = (await ensureAccountRuntime(accountId))?.storage;
      if (!storage) {
        failedAccountIds.push(accountId);
        continue;
      }
      const answer = await read(storage, accountId);
      if (answer !== undefined) answers.set(accountId, answer);
    } catch (error) {
      logger.warn(`[Accounts] ${what}: skipping account`, accountLogLabel(accountId), failureCause(error));
      failedAccountIds.push(accountId);
    }
    await yieldToEventLoop();
  }
  return { answers, failedAccountIds };
}

/** {@link eachAccount} for the INBOX. An account without one yet (never synced) has no answer. */
const eachInbox = <T>(
  accountIds: readonly string[],
  what: string,
  read: (storage: AccountStorage, inbox: FolderRecord, accountId: string) => Promise<T>,
): Promise<PerAccount<T>> => eachAccount(accountIds, what, async (storage, accountId) => {
  const inbox = findInboxFolder(await storage.getFolders());
  return inbox ? read(storage, inbox, accountId) : undefined;
});

/** No account at all could be read: the view failed, it is not empty. */
const everyAccountFailed = (accountIds: readonly string[], failed: readonly string[]): boolean =>
  failed.length > 0 && failed.length === new Set(accountIds).size;

export type UnifiedAnswer<T> = { data: T; failedAccountIds: string[] } | null;

/** One page of a section of All Inboxes, each row tagged with its account. `null`: no account could be read. */
export async function unifiedSectionPage(request: {
  accountIds: readonly string[];
  filter: string;
  limit?: number;
  offset?: number;
  viewFilter?: ViewFilter;
}): Promise<UnifiedAnswer<EmailRecord[]>> {
  const { accountIds, filter, viewFilter } = request;
  const { limit, offset } = pageOf(request);

  const ranked = await eachInbox(accountIds, 'section page', async (storage, { path: folderPath }, accountId): Promise<ThreadRank[]> =>
    (await storage.getSectionRanks(filter, { limit: offset + limit, offset: 0, folderPath, viewFilter }))
      .map((rank) => ({ ...rank, accountId })));

  const page = mergeRankedPage([...ranked.answers.values()], { limit, offset, priorityFirst: viewFilter?.priorityFirst });
  const wanted = new Map<string, string[]>();
  for (const { accountId, threadId } of page) wanted.set(accountId, [...(wanted.get(accountId) ?? []), threadId]);
  const loaded = await eachInbox([...wanted.keys()], 'section rows', async (storage, _inbox, accountId) => {
    const threads = new Map<string, EmailRecord[]>();
    for (const email of await storage.getConversationRows(wanted.get(accountId)!)) {
      const threadId = email.threadId || email.id;
      threads.set(threadId, [...(threads.get(threadId) ?? []), { ...email, accountId }]);
    }
    return threads;
  });

  const failedAccountIds = [...ranked.failedAccountIds, ...loaded.failedAccountIds];
  if (everyAccountFailed(accountIds, failedAccountIds)) return null;
  // In the order of the page, never account by account: what is next in the
  // answer is next on screen.
  return { data: page.flatMap(({ accountId, threadId }) => loaded.answers.get(accountId)?.get(threadId) ?? []), failedAccountIds };
}

/** How many conversations each section of All Inboxes holds: the sum of the accounts' own counts. */
export async function unifiedSectionCounts(request: {
  accountIds: readonly string[];
  filters: string[];
  viewFilter?: ViewFilter;
}): Promise<UnifiedAnswer<Record<string, number>>> {
  const { accountIds, filters, viewFilter } = request;
  const counted = await eachInbox(accountIds, 'section counts', (storage, { path }) => storage.getSectionCounts(filters, path, viewFilter));
  if (everyAccountFailed(accountIds, counted.failedAccountIds)) return null;
  const totals = Object.fromEntries(filters.map((filter) => [
    filter, [...counted.answers.values()].reduce((sum, counts) => sum + (counts[filter] ?? 0), 0),
  ]));
  return { data: totals, failedAccountIds: counted.failedAccountIds };
}

/**
 * One page of an AI category (or a quick filter) over the accounts' INBOXes,
 * newest first. Each account hands over its first `offset + limit`
 * conversations, so none is lost where two pages meet.
 */
export async function unifiedCategoryPage(request: {
  accountIds: readonly string[];
  limit?: number;
  offset?: number;
  filter?: ViewFilter;
  aiCategory?: string;
}): Promise<UnifiedAnswer<{ emails: EmailRecord[]; total: number; hasMore: boolean }>> {
  const { accountIds, filter, aiCategory } = request;
  const { limit, offset } = pageOf(request);
  const read = await eachInbox(accountIds, 'category page', async (storage, { path: folderPath }, accountId) => {
    const query: SearchQuery = {
      query: '', scope: 'folder', folderPath,
      collapseThreads: true, listed: true, limit: offset + limit, offset: 0,
      ...(aiCategory ? { aiCategory } : {}),
      ...(filter?.isUnread !== undefined ? { isUnread: filter.isUnread } : {}),
      ...(filter?.isFlagged ? { isFlagged: true } : {}),
      ...(filter?.hasAttachments ? { hasAttachments: true } : {}),
      ...(filter?.noCategory ? { noCategory: true } : {}),
    };
    const emails = await storage.searchEmails(query);
    await yieldToEventLoop();
    // The "of N", counted under the SAME filter: the rows are only a window of it.
    return { emails: emails.map((email) => ({ ...email, accountId })), total: await storage.searchEmailsCount(query) };
  });
  if (everyAccountFailed(accountIds, read.failedAccountIds)) return null;
  const answers = [...read.answers.values()];
  const total = answers.reduce((sum, answer) => sum + answer.total, 0);
  return {
    data: { emails: pageThreadMatches(answers.flatMap((answer) => answer.emails), limit, offset, { listed: true }), total, hasMore: offset + limit < total },
    failedAccountIds: read.failedAccountIds,
  };
}

/** How many conversations each AI category holds in the accounts' INBOXes together: the numbers on the category tabs. */
export async function unifiedCategoryCounts(accountIds: readonly string[], mode: 'unread' | 'total'): Promise<UnifiedAnswer<Record<string, number>>> {
  const counted = await eachInbox(accountIds, 'category counts', async (storage, inbox) => storage.getDynamicCategoryCounts(inbox.id, mode));
  if (everyAccountFailed(accountIds, counted.failedAccountIds)) return null;
  const totals: Record<string, number> = {};
  for (const counts of counted.answers.values()) {
    for (const [slug, count] of Object.entries(counts)) totals[slug] = (totals[slug] ?? 0) + (count ?? 0);
  }
  return { data: totals, failedAccountIds: counted.failedAccountIds };
}

/**
 * One page of the Snoozed view of several accounts, as each account pages its
 * own: by conversation, the one that comes back first on top.
 */
export async function unifiedSnoozedPage(request: {
  accountIds: readonly string[];
  limit?: number;
  offset?: number;
}): Promise<UnifiedAnswer<{ emails: EmailRecord[]; total: number }>> {
  const { accountIds } = request;
  const { limit, offset } = pageOf(request);
  const read = await eachAccount(accountIds, 'snoozed page', async (storage, accountId) => ({
    emails: (await storage.getSnoozedEmailRecords({ limit: offset + limit, offset: 0 })).map((email) => ({ ...email, accountId })),
    total: await storage.getSnoozedCount(),
  }));
  if (everyAccountFailed(accountIds, read.failedAccountIds)) return null;

  const conversations = new Map<string, { back: number; emails: EmailRecord[] }>();
  for (const email of [...read.answers.values()].flatMap((answer) => answer.emails)) {
    const key = JSON.stringify([email.accountId, email.threadId || email.id]);
    const back = email.snoozeUntil ?? Infinity;
    const conversation = conversations.get(key);
    if (!conversation) conversations.set(key, { back, emails: [email] });
    else {
      conversation.back = Math.min(conversation.back, back);
      conversation.emails.push(email);
    }
  }
  // Stable: conversations of the same moment stay as their account listed them,
  // so none is skipped or repeated where two pages meet.
  const page = [...conversations.values()].sort((a, b) => a.back - b.back).slice(offset, offset + limit);
  return {
    data: {
      emails: page.flatMap((conversation) => conversation.emails),
      total: [...read.answers.values()].reduce((sum, answer) => sum + answer.total, 0),
    },
    failedAccountIds: read.failedAccountIds,
  };
}

/** How many conversations are snoozed in these accounts together: the number beside Snoozed. */
export async function unifiedSnoozedCount(accountIds: readonly string[]): Promise<UnifiedAnswer<number>> {
  const counted = await eachAccount(accountIds, 'snoozed count', (storage) => storage.getSnoozedCount());
  if (everyAccountFailed(accountIds, counted.failedAccountIds)) return null;
  return { data: [...counted.answers.values()].reduce((sum, count) => sum + count, 0), failedAccountIds: counted.failedAccountIds };
}
