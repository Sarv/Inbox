import type { ParsedSearchQuery } from '@sarvinbox/core';

import type { SearchQuery } from '../utils/search-query';

// Pure decision helpers for the local-first → server search escalation. Kept
// framework-free so the "when do we reach past the local index to the server?"
// rules are unit-testable without a store or IPC.

/**
 * Whether a parsed search query carries a term an IMAP SERVER SEARCH can honour
 * (text / header / date / size) — as opposed to local-only concepts (aiCategory,
 * labels, has:attachment). Server escalation is pointless without one. Mirrors
 * core's `hasServerSearchableCriteria`, kept here so the renderer needn't drag in
 * the core IMAP module, and shared by the store (escalation gate) and the list
 * (whether to offer the button) so the two can never disagree.
 */
export function hasServerSearchableParsedQuery(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  const query = parsed as Record<string, unknown>;
  const textQuery = query.textQuery;
  return Boolean(
    (typeof textQuery === 'string' && textQuery.trim()) ||
      query.from ||
      query.to ||
      query.cc ||
      query.subject ||
      query.dateFrom ||
      query.dateTo ||
      query.sizeMin ||
      query.sizeMax,
  );
}

/** The server counts whole days on its own clock, which can be a day away from this one, either way. */
const SERVER_CLOCK_MARGIN_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * The part of a search a mail server can answer: every filter it has a word
 * for. What it has none for (attachments, labels, categories, `-word`) is left
 * out, never guessed: the local search that follows applies the whole query to
 * what the server added.
 */
export function serverSearchQuery(parsed: SearchQuery): ParsedSearchQuery {
  const { textQuery, from, to, cc, subject, isUnread, isFlagged, dateFrom, dateTo, sizeMin, sizeMax } = parsed;
  return {
    textQuery, from, to, cc, subject, isUnread, isFlagged, sizeMin, sizeMax,
    dateFrom: dateFrom === undefined ? undefined : dateFrom * 1000 - SERVER_CLOCK_MARGIN_MS,
    dateTo: dateTo === undefined ? undefined : dateTo * 1000 + SERVER_CLOCK_MARGIN_MS,
  };
}

export interface AutoEscalateParams {
  /** Does the query carry a text/header/date term the server can act on? A pure
   *  flag/category filter is fully answered locally — never escalate it. */
  hasServerSearchableTerms: boolean;
  /** Rows the local search returned for the page we just loaded. */
  localResultCount: number;
  /** One page size (getEmailsPerPage()). "Thin" = didn't even fill a page. */
  pageSize: number;
  /** Which page we just loaded — only the FIRST page auto-escalates. */
  page: number;
  /** Whether a server search already ran for this exact query. */
  alreadyRanServer: boolean;
  /** Unified ("All Inboxes") fans out across accounts and has no single folder
   *  to SEARCH — server escalation is single-account/single-folder only. */
  isUnifiedView: boolean;
}

/**
 * Decide whether to AUTOMATICALLY escalate to a server search after a local
 * page load. Conservative on purpose: only the first page, only when local came
 * back thin, only for queries the server can actually help with, and never twice
 * for the same query. The explicit "Search server" button bypasses all of this.
 */
export function shouldAutoEscalateToServer(params: AutoEscalateParams): boolean {
  const {
    hasServerSearchableTerms,
    localResultCount,
    pageSize,
    page,
    alreadyRanServer,
    isUnifiedView,
  } = params;
  if (!hasServerSearchableTerms) return false;
  if (isUnifiedView) return false;
  if (page !== 0) return false;
  if (alreadyRanServer) return false;
  return localResultCount < pageSize;
}

/**
 * Whether the manual "Search server" affordance should be offered at all. Shown
 * whenever a server-searchable query is active in a single-account/folder view —
 * so the user can force a server sweep even when local returned a full page.
 */
export function canOfferServerSearch(params: {
  hasServerSearchableTerms: boolean;
  isUnifiedView: boolean;
}): boolean {
  return params.hasServerSearchableTerms && !params.isUnifiedView;
}

/** What the screen says when a server search did not run to its end and main gave no sentence of its own. */
export const SERVER_SEARCH_FAILED = 'Could not search the mail server. Try again.';

/** How many of the newest matches one server search looks at; searching again looks this much further back. */
export const SERVER_SEARCH_STEP = 200;

/** How many folders one press of "Search server" asks about: each is opened and searched in turn. */
export const SERVER_SEARCH_FOLDERS = 20;

/** What is known of a folder the server was asked about for the search on screen. */
export interface AskedFolder {
  /** How often it was searched to the end: each time looks further back. */
  runs: number;
  /** It has older matches than were looked at. */
  more: boolean;
  failed: boolean;
}

/**
 * The folders the next press asks about: those not asked yet, then those with
 * older matches, then those that failed. With none of these, all of them again:
 * mail may have arrived.
 */
export function nextServerFolders<F extends { id?: string }>(folders: readonly F[], asked: ReadonlyMap<string | undefined, AskedFolder>): F[] {
  const known = (folder: F) => asked.get(folder.id);
  const next = [
    ...folders.filter((folder) => !known(folder)),
    ...folders.filter((folder) => known(folder)?.more && !known(folder)!.failed),
    ...folders.filter((folder) => known(folder)?.failed),
  ];
  return (next.length > 0 ? next : folders).slice(0, SERVER_SEARCH_FOLDERS);
}

/** Folders in a sentence: by name while they are few. */
const folderNames = (names: readonly string[]): string => (names.length > 2 ? `${names.length} folders` : names.join(' and '));
const folderCount = (count: number): string => (count === 1 ? '1 folder' : `${count} folders`);

/**
 * One line about a search of several folders on the server. `found` are those
 * that brought something, `searched` those searched to the end, `left` how many
 * of `place` were not asked at all, so nobody takes "nothing more" for all of it.
 */
export function describeServerFolders(
  result: { skipped: boolean; inserted: number; more: boolean; found: readonly string[]; searched: readonly string[]; failed: number; left: number; place: string },
  added: number,
): string | null {
  const everywhere = result.failed === 0 && result.left === 0;
  const where = result.found.length > 0 ? folderNames(result.found) : everywhere ? result.place : folderNames(result.searched);
  const line = describeServerSearchResult(result, added, where);
  if (line === null) return null;
  const notes = [
    result.failed > 0 && `${folderCount(result.failed)} could not be searched.`,
    result.left > 0 && `The other ${folderCount(result.left).replace(/^1 /, '')} ${result.left === 1 ? 'was' : 'were'} not searched there.`,
  ].filter(Boolean);
  return [line, ...notes].join(' ');
}

/**
 * One line about a completed server search of `folder`. `added` is how many
 * conversations it brought to the list, not how many emails it downloaded:
 * those can belong to a conversation that is listed already, or miss a filter
 * the server cannot check.
 */
export function describeServerSearchResult(
  result: { skipped: boolean; inserted: number; more: boolean },
  added: number,
  folder: string,
): string | null {
  if (result.skipped) return null;
  const older = result.more ? ' Search the server again for older matches.' : '';
  if (added > 0) return `Found ${added} more on the server, in ${folder}.${older}`;
  if (result.inserted > 0) {
    return `Downloaded ${result.inserted} more ${result.inserted === 1 ? 'email' : 'emails'} from the server, in ${folder}, but no new conversation for this list.${older}`;
  }
  return result.more
    ? `Nothing new among the newest matches on the server, in ${folder}.${older}`
    : `Nothing more on the server, in ${folder}.`;
}
