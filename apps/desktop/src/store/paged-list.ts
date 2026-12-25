/**
 * The list on screen, and how one page of it is read. Every list is a list of
 * conversations: the page, its total and the rows are counted in the same unit,
 * so "26-50 of 60" is what it says, and no conversation is on two pages.
 *
 * `inbox-loader.ts` does the rest (what is on screen while it is read, what a
 * failed read leaves, the page before when this one is gone), once for all of
 * them. An AI category is read by `category-view-query.ts`.
 */
import type { EmailRecord, FolderRecord } from '@sarvinbox/core';

import { isSmartPrioritizeEnabled } from '../utils/thread-utils';

import {
  inboxListSection, inboxRequestOf, inboxScopeOf, isInboxView, listScopeKey, readInboxPage, readSnoozedPage, type InboxPage,
} from './inbox-scope';
import { fetchVirtualFolderTotal, LABEL_VIEW_PREFIX } from './list-rows';
import type { EmailStore } from './types';

export interface ListPageRequest {
  limit: number;
  offset: number;
  /** Ask for the total too: the heavy half, and the same on every page. */
  count: boolean;
}

export interface PagedList {
  /** Names the list, its quick filter included: an answer for another one is dropped. */
  key: string;
  /** Null: it could not be read, which is not "no mail". */
  read: (page: ListPageRequest) => Promise<InboxPage | null>;
  /** The folder whose older mail, still on the server, comes after the last page. */
  olderMailIn?: FolderRecord;
}

type Rows = { success: boolean; data?: unknown[]; total?: number } | undefined;

/** The rows main answered with. Its count, when it gave one, is the total. */
const pageOf = (answer: Rows, total: number | null = answer?.total ?? null): InboxPage | null =>
  answer?.success && answer.data ? { emails: answer.data as EmailRecord[], total, failedAccountIds: [] } : null;

/** A page of a view over all folders, with its number from the count the sidebar shows. */
async function readView(name: string, count: boolean, rows: Promise<Rows>): Promise<InboxPage | null> {
  const [answer, total] = await Promise.all([rows, count ? fetchVirtualFolderTotal(name) : null]);
  // 0 is also "could not be counted": the rows say how many there are at least.
  return pageOf(answer, total || null);
}

/** The list on screen when it is one that is paged; null for the inbox in its sections, a category and the views that list no mail. */
export function pagedListOf(state: EmailStore): PagedList | null {
  if (state.viewingAICategory) return null;
  const { emails, ai } = window.electronAPI;

  const section = inboxListSection(state);
  const request = section ? inboxRequestOf(state) : null;
  if (section && request) {
    const whole = section === 'all' && !state.activeInboxFilter;
    return {
      key: JSON.stringify([request.scope.key, section, state.activeInboxFilter]),
      read: (page) => readInboxPage(request, section, page),
      olderMailIn: whole ? state.folders?.find((folder) => folder.path === inboxScopeOf(state)?.folderPath) : undefined,
    };
  }
  if (isInboxView(state)) return null;

  const key = listScopeKey(state);
  if (state.viewingSnoozed) {
    // Its number comes with every page: mail leaves this list by itself.
    return { key, read: ({ limit, offset }) => readSnoozedPage(state, { limit, offset }) };
  }
  const view = state.selectedVirtualFolder;
  if (view === 'virtual-all') return { key, read: ({ limit, offset, count }) => readView(view, count, emails.getAll(limit, offset)) };
  if (view === 'virtual-starred') return { key, read: ({ limit, offset, count }) => readView(view, count, emails.getStarred(limit, offset)) };
  if (view === 'virtual-important') {
    return { key, read: ({ limit, offset, count }) => readView(view, count, emails.getImportant(limit, offset, isSmartPrioritizeEnabled())) };
  }
  if (view?.startsWith(LABEL_VIEW_PREFIX)) {
    const label = view.slice(LABEL_VIEW_PREFIX.length);
    return { key, read: async ({ limit, offset, count }) => pageOf(await ai.getByCategory(label, limit, offset, undefined, count)) };
  }
  const folderId = state.selectedFolderId;
  if (view || !folderId) return null;
  return {
    key,
    read: async ({ limit, offset }) => pageOf(await emails.list(folderId, limit, offset)),
    olderMailIn: state.folders?.find((folder) => folder.id === folderId),
  };
}
