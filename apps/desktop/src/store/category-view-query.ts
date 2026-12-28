import type { EmailRecord, ViewFilter } from '@sarvinbox/core';
import { createLogger } from '@sarvinbox/core/logger';

import type { SearchQuery } from '../utils/search-query';
import { threadRowCount } from '../utils/thread-utils';

import { fetchAICategoryTotal } from './helpers';
import { ALL_INBOXES, allInboxesAccountIds } from './inbox-scope';
import type { EmailStore } from './types';

const log = createLogger('CategoryView');

/** Category tabs retain the inbox quick-filter without becoming a text search. */
export function categoryViewQuery(category: string, folderId: string | null, filter: ViewFilter | null): SearchQuery | null {
  if (!filter) return null;
  return {
    aiCategory: category,
    listed: true,
    ...(folderId ? { folderId } : {}),
    ...(filter.isUnread !== undefined ? { isUnread: filter.isUnread } : {}),
    // These ViewFilter fields narrow only when true; search also accepts false
    // as an inverse predicate, so do not pass the inactive values through.
    ...(filter.isFlagged ? { isFlagged: true } : {}),
    ...(filter.hasAttachments ? { hasAttachments: true } : {}),
    ...(filter.noCategory ? { noCategory: true } : {}),
  };
}

function pageCategoryView(query: SearchQuery, limit: number, offset: number) {
  const pagedQuery = { ...query, limit, offset };
  return window.electronAPI.ai.search(pagedQuery);
}

/** The filtered paginator total must use the same predicate as its page query. */
async function countCategoryView(query: SearchQuery): Promise<number> {
  try {
    const result = await window.electronAPI.ai.searchCount(query);
    return result?.success && typeof result.data === 'number' ? result.data : 0;
  } catch {
    return 0;
  }
}

/** One page of a category list. */
export interface CategoryPage {
  emails: EmailRecord[];
  /** How many conversations the category holds here; 0 when that is not known. */
  total: number;
  hasMoreEmails: boolean;
  /** All Inboxes: accounts whose mail is missing here because they could not be read. */
  failedAccountIds: string[];
}

/**
 * Read one page of the open view's category: of the account on screen, or merged
 * over the accounts of All Inboxes. `knownTotal` is the total the list has
 * already (it is the same on every page); 0 asks again. Null: it could not be
 * read, which is not an empty category.
 */
export async function readCategoryPage(
  state: Pick<EmailStore, 'accounts' | 'selectedFolderId' | 'selectedVirtualFolder' | 'activeInboxFilter'>,
  category: string,
  { limit, offset, knownTotal }: { limit: number; offset: number; knownTotal: number },
): Promise<CategoryPage | null> {
  const { selectedFolderId, selectedVirtualFolder, activeInboxFilter } = state;
  const pageOf = (emails: EmailRecord[], total: number, hasMore?: boolean, failedAccountIds: string[] = []): CategoryPage => {
    const rows = threadRowCount(emails);
    return { emails, total, failedAccountIds, hasMoreEmails: total ? offset + rows < total : hasMore ?? rows >= limit };
  };

  // Main's error text can name the category (a custom slug is the user's
  // words): whether it gave one, not what it says.
  const refused = (answer: { error?: string } | undefined): null => {
    log.error(`main could not load AI category emails (error=${answer?.error ? 'set' : 'none'})`);
    return null;
  };

  if (selectedVirtualFolder === ALL_INBOXES) {
    const result = await window.electronAPI.accounts.unifiedInbox({
      accountIds: allInboxesAccountIds(state.accounts), limit, offset, aiCategory: category,
      ...(activeInboxFilter ? { filter: activeInboxFilter } : {}),
    });
    if (!result?.success || !result.data) return refused(result);
    return pageOf(result.data.emails, result.data.total ?? 0, result.data.hasMore, result.failedAccountIds);
  }

  const query = categoryViewQuery(category, selectedFolderId, activeInboxFilter);
  const [result, total] = await Promise.all([
    query ? pageCategoryView(query, limit, offset) : window.electronAPI.ai.getByCategory(category, limit, offset, selectedFolderId ?? undefined),
    knownTotal > 0 ? knownTotal
      : query ? countCategoryView(query) : fetchAICategoryTotal({ category, selectedFolderId }),
  ]);
  return result?.success && result.data ? pageOf(result.data, total) : refused(result);
}
