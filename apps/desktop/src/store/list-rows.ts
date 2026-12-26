/**
 * The rows of the list on screen, and their number. Apart from `helpers.ts`,
 * which brings the AI service with it: everything that changes a list needs
 * these, and must not load that much for them.
 */
import type { EmailRecord } from '@sarvinbox/core';

import { threadRowCount } from '../utils/thread-utils';

import type { EmailStore } from './types';

/** The view of one label's mail (`selectedVirtualFolder`), before the label's name. */
export const LABEL_VIEW_PREFIX = 'label:';

/** The folders on the server that are the open label ("Show in webmail"): their mail is in its list. */
export function openLabelFolders({ selectedVirtualFolder: view, labels = [] }: Partial<Pick<EmailStore, 'selectedVirtualFolder' | 'labels'>>): string[] {
  if (!view?.startsWith(LABEL_VIEW_PREFIX)) return [];
  const name = view.slice(LABEL_VIEW_PREFIX.length);
  return labels.find((label) => label.name === name)?.serverFolders?.map((folder) => folder.path) ?? [];
}

/**
 * The patch for rows that leave the lists on screen, or come back into them.
 * The number above a list counts its conversations, so it moves with them; 0 is
 * a number nobody knows and stays that. The next read asks the database again.
 */
export function listRowsPatch(
  state: { emails: EmailRecord[]; searchResults: EmailRecord[]; emailsTotal?: number; searchTotal?: number },
  next: { emails: EmailRecord[]; searchResults: EmailRecord[] },
): { emails: EmailRecord[]; searchResults: EmailRecord[]; emailsTotal: number; searchTotal: number } {
  const moved = (total: number | undefined, before: EmailRecord[], after: EmailRecord[]) =>
    total ? Math.max(0, total + (before === after ? 0 : threadRowCount(after) - threadRowCount(before))) : 0;
  return {
    ...next,
    emailsTotal: moved(state.emailsTotal, state.emails, next.emails),
    searchTotal: moved(state.searchTotal, state.searchResults, next.searchResults),
  };
}

/**
 * The row to stand on once the open mail is closed: the one it was opened from,
 * while the list has it, so the place is found again and a key acts on it.
 */
export function rowOfOpenMail(state: Partial<Pick<EmailStore, 'selectedEmailId' | 'highlightedEmailId' | 'viewAccountId' | 'searchQuery' | 'searchResults' | 'emails' | 'threadEmails'>>): string | null {
  const { selectedEmailId: openId, highlightedEmailId = null, viewAccountId } = state;
  if (!openId) return highlightedEmailId;
  const rows = (state.searchQuery ? state.searchResults : state.emails) ?? [];
  if (rows.some((row) => row.id === openId)) return openId;
  // Another message of the conversation; the same thread id is in every account.
  const threadId = state.threadEmails?.find((row) => row.id === openId)?.threadId;
  const row = threadId && rows.find((each) => each.threadId === threadId && (each.accountId ?? null) === (viewAccountId ?? null));
  return row ? row.id : highlightedEmailId;
}

/** Which count from `emails:getVirtualFolderCounts` heads which virtual list. */
const VIRTUAL_FOLDER_COUNT_KEYS: Record<string, 'all' | 'starred' | 'important' | 'snoozed'> = {
  'virtual-all': 'all',
  'virtual-starred': 'starred',
  'virtual-important': 'important',
  'virtual-snoozed': 'snoozed',
};

/**
 * The "of N" denominator for a static virtual folder (All Email / Starred /
 * Important / Snoozed).
 *
 * One COUNT(*) round trip per view, invariant while paging — callers fetch it on
 * page 0 and reuse it, the same way the section and AI-category views do. Every
 * listing shows "X-Y of N"; a view with no countable source would otherwise page
 * with a bare "1-100" and no idea how much mail is behind it.
 *
 * Returns 0 on any failure, which the Paginator reads as "total unknown" and
 * falls back to hasMore-gated paging rather than showing a wrong number.
 */
export const fetchVirtualFolderTotal = async (virtualFolder: string): Promise<number> => {
  const key = VIRTUAL_FOLDER_COUNT_KEYS[virtualFolder];
  if (!key) return 0;
  try {
    // Ask for THIS view's count only — each one is a full tag scan.
    const res = await window.electronAPI.emails.getVirtualFolderCounts([key]);
    return res?.success && res.data ? (res.data[key] ?? 0) : 0;
  } catch {
    return 0;
  }
};
