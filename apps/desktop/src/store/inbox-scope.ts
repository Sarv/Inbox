/**
 * Whose mail an inbox view lists, and how it is read.
 *
 * Inbox and All Inboxes are ONE view over two scopes: the INBOX of the account
 * on screen, or that of every account shown in All Inboxes. Sections, order,
 * paging, counts and refreshes are the same code for both; only what is asked
 * here differs. (All Inboxes used to be a second, flat list: no sections, a page
 * cut newest first and shown by AI score, so new mail was missing from the top.)
 *
 * All Email has a scope too, for what counts as unread in it
 * ({@link inboxListFolder}). It is no inbox view ({@link isInboxView}): it has
 * no sections, whatever the inbox type is.
 */
import type { EmailRecord, ViewFilter } from '@sarvinbox/core';

import type { InboxSection } from '../config/inbox-types';
import { isSmartPrioritizeEnabled } from '../utils/thread-utils';

import type { EmailStore } from './types';

/** The merged view over the accounts' inboxes (`selectedVirtualFolder`). */
export const ALL_INBOXES = 'virtual-unified';

export interface InboxScope {
  /** Names the scope: rows and totals read for one are never shown, counted or kept under another. */
  key: string;
  /** All Inboxes: the accounts it lists. Null: the account on screen. */
  accountIds: string[] | null;
  /** The folder of the account on screen; undefined for every folder (All Email). */
  folderPath?: string;
}

/** The part of the mail store that says which view is open. Tests and callers may hold less of it. */
type ViewState = Partial<Pick<EmailStore,
  'accounts' | 'activeAccountId' | 'folders' | 'selectedFolderId' | 'selectedVirtualFolder' | 'viewingSnoozed' | 'snoozedInAllInboxes'
  | 'viewingAICategory' | 'viewingSection' | 'searchQuery' | 'inboxType' | 'inboxSections' | 'activeInboxFilter'
  | 'sectionData' | 'sectionScope'>>;

/** The accounts All Inboxes lists. */
export const allInboxesAccountIds = (accounts: EmailStore['accounts'] | undefined): string[] =>
  (accounts ?? []).filter((account) => account.includeInUnified !== false).map((account) => account.id);

/** Does the view on screen list mail of several accounts: All Inboxes, or Snoozed opened from there? */
export const listsAllInboxes = (state: ViewState): boolean =>
  state.viewingSnoozed ? !!state.snoozedInAllInboxes : state.selectedVirtualFolder === ALL_INBOXES;

/**
 * Whose snoozed mail the Snoozed view lists, or would list if it were opened
 * now: the accounts of All Inboxes from there, else (null) the account on screen.
 */
export const snoozedAccountIds = (state: ViewState): string[] | null =>
  listsAllInboxes(state) ? allInboxesAccountIds(state.accounts) : null;

/**
 * The account All Inboxes has to take in, when it lists none of these: it would
 * be empty with no reason given. Null when it lists one. An account that is
 * leaving is taken only when there is no other.
 */
export const accountForEmptyAllInboxes = (accounts: EmailStore['accounts'], leaving: readonly string[]): string | null =>
  allInboxesAccountIds(accounts).length > 0 ? null : (accounts.find((account) => !leaving.includes(account.id)) ?? accounts[0])?.id ?? null;

const isInboxFolderOpen = (state: ViewState): boolean =>
  !!state.selectedFolderId && state.folders?.find((folder) => folder.id === state.selectedFolderId)?.path === 'INBOX';

/** The scope of the view that is open, whatever lies over it (a category, a search); null when it has none. */
export function inboxScopeOf(state: ViewState): InboxScope | null {
  if (state.viewingSnoozed) return null;
  if (state.selectedVirtualFolder === ALL_INBOXES) {
    const accountIds = allInboxesAccountIds(state.accounts);
    return { key: JSON.stringify(['all-inboxes', ...[...accountIds].sort()]), accountIds };
  }
  if (state.selectedVirtualFolder === 'virtual-all') {
    return { key: JSON.stringify(['all-email', state.activeAccountId ?? null]), accountIds: null };
  }
  if (state.selectedVirtualFolder || !isInboxFolderOpen(state)) return null;
  return { key: JSON.stringify(['inbox', state.activeAccountId ?? null]), accountIds: null, folderPath: 'INBOX' };
}

/** Names the list that is open, whatever lies over it: an inbox by its scope, every other one by what was chosen. */
export const listScopeKey = (state: ViewState): string => inboxScopeOf(state)?.key
  ?? JSON.stringify([
    'list', state.activeAccountId ?? null, state.selectedFolderId ?? null, state.selectedVirtualFolder ?? null, !!state.viewingSnoozed,
    state.viewingSnoozed ? snoozedAccountIds(state) : null,
  ]);

/** Is this folder, or this merged view, on screen already with nothing over it? Choosing it again changes nothing then. */
export const isViewOpen = (state: EmailStore, view: Pick<EmailStore, 'selectedFolderId' | 'selectedVirtualFolder'>): boolean =>
  state.selectedFolderId === view.selectedFolderId && state.selectedVirtualFolder === view.selectedVirtualFolder
  && !state.viewingSnoozed && !state.viewingAICategory && !state.viewingSection && !state.selectedEmailId
  && !state.searchQuery && !state.activeInboxFilter;

/** Is Inbox or All Inboxes open? */
export const isInboxView = (state: ViewState): boolean =>
  !state.viewingSnoozed && (state.selectedVirtualFolder === ALL_INBOXES || (!state.selectedVirtualFolder && isInboxFolderOpen(state)));

/**
 * The folder whose mail the list on screen shows, for what counts as unread in
 * it (`threadUnreadIn`): the INBOX for both inboxes, null for All Email.
 * Undefined for every other list, and while a category or a search lies over it.
 */
export function inboxListFolder(state: ViewState): string | null | undefined {
  if (state.viewingAICategory || state.searchQuery) return undefined;
  const scope = inboxScopeOf(state);
  return scope ? scope.folderPath ?? (scope.accountIds ? 'INBOX' : null) : undefined;
}

/**
 * List reads may finish after the user selects another account or tab, or after
 * All Inboxes lists other accounts: mail of one that was removed or left out
 * must not come back with an answer asked for before.
 */
export function emailListViewKey(state: ViewState): string {
  return JSON.stringify([
    state.activeAccountId, state.selectedFolderId, state.selectedVirtualFolder, inboxScopeOf(state)?.key,
    state.viewingAICategory, state.viewingSection, state.viewingSnoozed,
    state.searchQuery, state.activeInboxFilter, state.inboxType,
    ...(state.viewingSnoozed ? [snoozedAccountIds(state)] : []),
  ]);
}

/** The sections of the inbox, in the user's order. */
export const sectionsOf = (state: ViewState): InboxSection[] =>
  state.inboxType === 'default' ? [] : (state.inboxSections ?? []).filter((section) => section.filter !== 'none');

/** Does the inbox type split the inbox into sections? */
export const hasInboxSections = (state: ViewState): boolean => sectionsOf(state).length > 0;

/** Is the list on screen an inbox in its sections? */
export const showsInboxSections = (state: ViewState): boolean =>
  isInboxView(state) && hasInboxSections(state) && !state.viewingAICategory && !state.viewingSection && !state.searchQuery;

/**
 * The section whose conversations the list on screen pages through as ONE list:
 * the one opened full size, or the whole inbox when its type has no sections.
 * Null for every other list.
 */
export function inboxListSection(state: ViewState): string | null {
  if (state.viewingAICategory) return null;
  if (state.viewingSection) return inboxScopeOf(state) ? state.viewingSection : null;
  return isInboxView(state) && !hasInboxSections(state) ? 'all' : null;
}

const NO_SECTION_DATA: EmailStore['sectionData'] = {};

/**
 * What the rows in `sectionData` were read for: the scope, the quick filter and
 * the sections. Section ids are used again by other inbox types with another
 * meaning ('section-1' is Important in one and Unread in the next), and the rows
 * of "Filtered: Unread" are not the inbox: opened again without the filter, it
 * showed them, and their numbers, as if they were all there is.
 */
export function sectionStampOf(state: ViewState): string | null {
  const scope = inboxScopeOf(state);
  return scope && JSON.stringify([scope.key, state.activeInboxFilter ?? null, ...sectionsOf(state).map((section) => [section.id, section.filter])]);
}

/**
 * The section rows that belong to the view that is open. `sectionData` outlives
 * a visit to another folder, so that coming back shows the sections at once: its
 * stamp says whose rows they are. No stamp: nothing was loaded yet.
 */
export function sectionDataInScope(state: ViewState): EmailStore['sectionData'] {
  const data = state.sectionData ?? NO_SECTION_DATA;
  return state.sectionScope == null || state.sectionScope === sectionStampOf(state) ? data : NO_SECTION_DATA;
}

/** For the `set()` that opens `next`: nothing when the kept sections are its own, else what drops them. */
export const sectionsForView = (state: ViewState, next: ViewState): Partial<Pick<EmailStore, 'sectionData' | 'sectionScope'>> => {
  const stamp = sectionStampOf({ ...state, ...next });
  return stamp && state.sectionScope && stamp !== state.sectionScope ? { sectionData: {}, sectionScope: null } : {};
};

/** How many conversations a section shows ("Show up to"). */
export const sectionPreviewSize = (section: Pick<InboxSection, 'maxItems'> | undefined): number =>
  section?.maxItems && section.maxItems > 0 ? section.maxItems : 25;

/** What a list of the open view asks the database for, fixed when the read starts. */
export interface InboxRequest {
  scope: InboxScope;
  viewFilter: ViewFilter;
}

/**
 * The quick filter and the sections of the view, and the order its rows are
 * shown in: a page cut in another order holds the wrong conversations. The
 * sections decide what "Everything else" is, so that each conversation is in
 * exactly one of them. Null when the open view has no scope.
 */
export function inboxRequestOf(state: ViewState): InboxRequest | null {
  const scope = inboxScopeOf(state);
  if (!scope) return null;
  const sections = sectionsOf(state).map((section) => section.filter);
  return {
    scope,
    viewFilter: {
      ...state.activeInboxFilter,
      ...(sections.length > 0 ? { sections } : {}),
      ...(isSmartPrioritizeEnabled() ? { priorityFirst: true } : {}),
    },
  };
}

/** One page of a section, or of any other list (`paged-list.ts`). */
export interface InboxPage {
  emails: EmailRecord[];
  /** How many conversations the list holds; null when that was not asked, or could not be counted. */
  total: number | null;
  /** All Inboxes: accounts whose mail is missing here because they could not be read. */
  failedAccountIds: string[];
}

/** Read one page of a section, with its count. Null: it could not be read, which is not "no mail". */
export async function readInboxPage(
  { scope, viewFilter }: InboxRequest,
  filter: string,
  page: { limit: number; offset: number; count?: boolean },
): Promise<InboxPage | null> {
  const { limit, offset, count = true } = page;
  const { accounts, emails } = window.electronAPI;
  const { priorityFirst: _order, ...counted } = viewFilter; // A count has no order.
  const { accountIds, folderPath } = scope;
  type Counts = Awaited<ReturnType<typeof accounts.unifiedSectionCounts>>;
  type Rows = Awaited<ReturnType<typeof accounts.unifiedSection>>;
  const [rows, counts]: [Rows, Counts | null] = await Promise.all([
    accountIds
      ? accounts.unifiedSection({ accountIds, filter, limit, offset, viewFilter })
      : emails.listBySection(filter, limit, offset, folderPath, viewFilter),
    !count ? null : accountIds
      ? accounts.unifiedSectionCounts({ accountIds, filters: [filter], viewFilter: counted })
      : emails.sectionCounts([filter], folderPath, counted),
  ]);
  if (!rows?.success || !rows.data) return null;
  return {
    emails: rows.data,
    total: counts?.success && counts.data ? counts.data[filter] ?? 0 : null,
    failedAccountIds: [...new Set([...(rows.failedAccountIds ?? []), ...(counts?.failedAccountIds ?? [])])],
  };
}

/** One page of the Snoozed view, by conversation, with its count. Null: it could not be read. */
export async function readSnoozedPage(
  state: ViewState,
  page: { limit: number; offset: number },
): Promise<{ emails: EmailRecord[]; total: number; failedAccountIds: string[] } | null> {
  const accountIds = snoozedAccountIds(state);
  const answer = await window.electronAPI.snooze.listEmails({ ...page, ...(accountIds ? { accountIds } : {}) });
  if (!answer?.success || !answer.data) return null;
  return { emails: answer.data, total: answer.total ?? 0, failedAccountIds: answer.failedAccountIds ?? [] };
}

/** Is an earlier section already showing these conversations? Its twin has none left. */
export const isRepeatedSection = (state: ViewState, section: InboxSection): boolean =>
  sectionsOf(state).find((other) => other.filter === section.filter)?.id !== section.id;

/** Mail that could not be read, for the view it was read for. */
export interface InboxProblem {
  scope: string;
  message: string;
}

/** Which accounts' mail is missing, or null when none is. One removed meanwhile has no address left to name. */
export function missingAccountsNote(
  accounts: EmailStore['accounts'],
  failedIds: readonly string[] | undefined,
  verb: 'search' | 'load',
): string | null {
  if (!failedIds?.length) return null;
  const names = failedIds.map((id) => accounts.find((account) => account.id === id)?.email ?? 'an account');
  return `Could not ${verb} ${names.join(', ')}. Mail from there is missing here.`;
}

const LIST_UNREADABLE = 'Could not load your mail.';
const ALL_INBOXES_UNREADABLE = 'Could not load All Inboxes.';
const SNOOZED_UNREADABLE = 'Could not load your snoozed emails.';

/** What to tell the user after these reads of the open list (null: one that failed): nothing when all of it was read. */
function inboxProblemOf(
  state: EmailStore,
  reads: ReadonlyArray<Pick<InboxPage, 'failedAccountIds'> | null>,
): InboxProblem | null {
  const scope = listScopeKey(state);
  if (reads.some((read) => read === null)) {
    const message = state.viewingSnoozed ? SNOOZED_UNREADABLE : inboxScopeOf(state)?.accountIds ? ALL_INBOXES_UNREADABLE : LIST_UNREADABLE;
    return { scope, message };
  }
  const failed = [...new Set(reads.flatMap((read) => read?.failedAccountIds ?? []))];
  const message = missingAccountsNote(state.accounts ?? [], failed, 'load');
  return message ? { scope, message } : null;
}

/** The patch for what was, or was not, readable in the open view. Empty when the store says so already. */
export function inboxProblemPatch(
  state: EmailStore,
  reads: ReadonlyArray<Pick<InboxPage, 'failedAccountIds'> | null>,
): Partial<Pick<EmailStore, 'inboxProblem'>> {
  const next = inboxProblemOf(state, reads);
  const said = state.inboxProblem ?? null;
  return next?.message === said?.message && next?.scope === said?.scope ? {} : { inboxProblem: next };
}

/** The problem to show over the view that is open. */
export const inboxProblemInView = (state: ViewState & Partial<Pick<EmailStore, 'inboxProblem'>>): string | null =>
  state.inboxProblem && !state.searchQuery && state.inboxProblem.scope === listScopeKey(state) ? state.inboxProblem.message : null;
