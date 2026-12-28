import { describe, expect, it } from 'vitest';

import {
  canOfferServerSearch,
  describeServerFolders,
  describeServerSearchResult,
  nextServerFolders,
  SERVER_SEARCH_FOLDERS,
  hasServerSearchableParsedQuery,
  serverSearchQuery,
  shouldAutoEscalateToServer,
} from '../../../../src/components/server-search';

// These decide WHEN the app reaches past the local index to the server, and what
// it tells the user afterwards. If they regress the failure is invisible: a
// searchable query never escalates (mail on the server stays hidden), or a
// flag-only query escalates and re-fetches the whole folder, or the status chip
// lies about what happened.

describe('hasServerSearchableParsedQuery', () => {
  it('is true for any text/header/date/size term', () => {
    // Regression: these are the terms the server can act on. A false here means
    // that query never gets a server round-trip and stays local-only.
    for (const parsed of [
      { textQuery: 'invoice' },
      { from: 'a@b.com' },
      { to: 'a@b.com' },
      { cc: 'a@b.com' },
      { subject: 'report' },
      { dateFrom: 1 },
      { dateTo: 1 },
      { sizeMin: 1 },
      { sizeMax: 1 },
    ]) {
      expect(hasServerSearchableParsedQuery(parsed)).toBe(true);
    }
  });

  it('is false for empty, whitespace-only text, flag-only, or non-object input', () => {
    // Regression: a pure flag/category query is fully answered locally; escalating
    // it re-fetches the folder for nothing. Blank text must not count as a term.
    expect(hasServerSearchableParsedQuery({})).toBe(false);
    expect(hasServerSearchableParsedQuery({ textQuery: '   ' })).toBe(false);
    expect(hasServerSearchableParsedQuery({ isUnread: true, aiCategory: 'Important' })).toBe(false);
    expect(hasServerSearchableParsedQuery(null)).toBe(false);
    expect(hasServerSearchableParsedQuery(undefined)).toBe(false);
    expect(hasServerSearchableParsedQuery('subject:x')).toBe(false);
  });
});

describe('serverSearchQuery', () => {
  // Breaks: a filter the server knows is dropped on the way, so it answers a
  // wider search and downloads mail nobody asked for.
  it('carries every filter a mail server can check', () => {
    const query = { textQuery: 'invoice', from: 'raj', to: 'me', cc: 'asha', subject: 'report', isUnread: true, isFlagged: true, sizeMin: 10, sizeMax: 20 };
    expect(serverSearchQuery(query)).toEqual(query);
  });

  // Breaks: a filter the server has no word for is sent as something else.
  it('leaves out what a server cannot check', () => {
    const sent = serverSearchQuery({ textQuery: 'invoice', hasAttachments: true, labels: ['Work'], tags: ['vip'], doesntHave: 'draft', noCategory: true, aiCategory: 'invoice', range: 'all' });
    expect(Object.entries(sent).filter(([, value]) => value !== undefined)).toEqual([['textQuery', 'invoice']]);
  });

  // Breaks: dates go out in seconds and mean 1970, so a dated search finds
  // nothing on the server; or mail of the first or last day is missed because
  // the server's day starts at another hour.
  it('sends dates in milliseconds, a little wider than asked', () => {
    const day = (value: string) => Date.parse(value) / 1000;
    const sent = serverSearchQuery({ dateFrom: day('2026-12-10T00:00:00Z'), dateTo: day('2026-12-12T23:59:59Z') });
    expect(new Date(sent.dateFrom!).toISOString()).toBe('2026-12-08T00:00:00.000Z');
    expect(new Date(sent.dateTo!).toISOString()).toBe('2026-12-14T23:59:59.000Z');
  });

  // A tag is local-only: the server has never heard of it. Breaks: a tag search
  // makes a server round-trip that can only come back empty.
  it('does not make a tag or a label server-searchable', () => {
    expect(hasServerSearchableParsedQuery({ tags: ['receipt'], labels: ['Work'] })).toBe(false);
  });
});

describe('shouldAutoEscalateToServer', () => {
  const base = {
    hasServerSearchableTerms: true,
    localResultCount: 2,
    pageSize: 25,
    page: 0,
    alreadyRanServer: false,
    isUnifiedView: false,
  };

  it('escalates on the first page when local came back thin', () => {
    // Regression: the core promise — a searchable query that under-fills the first
    // page must auto-reach the server so results are not silently truncated.
    expect(shouldAutoEscalateToServer(base)).toBe(true);
  });

  it('does not escalate when the local page is already full', () => {
    // Regression: a full page means local is plenty; an automatic server sweep
    // would be wasted work (the manual button still exists for a forced sweep).
    expect(shouldAutoEscalateToServer({ ...base, localResultCount: 25 })).toBe(false);
  });

  it('never escalates a flag-only query, past the first page, twice, or in unified view', () => {
    // Regression: each of these guards prevents a distinct waste/error — folder
    // re-fetch, mid-pagination churn, duplicate sweeps, or a no-single-folder view.
    expect(shouldAutoEscalateToServer({ ...base, hasServerSearchableTerms: false })).toBe(false);
    expect(shouldAutoEscalateToServer({ ...base, page: 1 })).toBe(false);
    expect(shouldAutoEscalateToServer({ ...base, alreadyRanServer: true })).toBe(false);
    expect(shouldAutoEscalateToServer({ ...base, isUnifiedView: true })).toBe(false);
  });
});

describe('canOfferServerSearch', () => {
  it('offers the manual button only for a searchable query in a single-folder view', () => {
    // Regression: the button must appear when (and only when) a server search can
    // actually run — offering it in unified view or for a flag-only query misleads.
    expect(canOfferServerSearch({ hasServerSearchableTerms: true, isUnifiedView: false })).toBe(true);
    expect(canOfferServerSearch({ hasServerSearchableTerms: false, isUnifiedView: false })).toBe(false);
    expect(canOfferServerSearch({ hasServerSearchableTerms: true, isUnifiedView: true })).toBe(false);
  });
});

describe('describeServerSearchResult', () => {
  const result = (over: Partial<{ skipped: boolean; inserted: number; more: boolean }> = {}) => ({ skipped: false, inserted: 0, more: false, ...over });

  // Breaks: the line says "all mail" while one folder was searched, or counts
  // downloads that the list, which checks every filter, does not show.
  it('says what the search added to the list, and which folder it covered', () => {
    expect(describeServerSearchResult(result({ inserted: 7 }), 3, 'Sent')).toBe('Found 3 more on the server, in Sent.');
    // Not downloaded now: their headers were here already.
    expect(describeServerSearchResult(result(), 2, 'Sent')).toBe('Found 2 more on the server, in Sent.');
    expect(describeServerSearchResult(result(), 0, 'Inbox')).toBe('Nothing more on the server, in Inbox.');
  });

  // Breaks: emails were found and downloaded, and the user is told there is
  // nothing more on the server.
  it('does not say "nothing more" when it downloaded emails that add no conversation', () => {
    expect(describeServerSearchResult(result({ inserted: 7 }), 0, 'Inbox'))
      .toBe('Downloaded 7 more emails from the server, in Inbox, but no new conversation for this list.');
    expect(describeServerSearchResult(result({ inserted: 1 }), 0, 'Inbox'))
      .toBe('Downloaded 1 more email from the server, in Inbox, but no new conversation for this list.');
  });

  // Breaks: only the newest matches are looked at in one search, and the user is
  // told there is nothing more while older ones are still on the server.
  it('says when older matches are still on the server', () => {
    const more = ' Search the server again for older matches.';
    expect(describeServerSearchResult(result({ inserted: 50, more: true }), 50, 'Inbox')).toBe(`Found 50 more on the server, in Inbox.${more}`);
    expect(describeServerSearchResult(result({ inserted: 2, more: true }), 0, 'Inbox'))
      .toBe(`Downloaded 2 more emails from the server, in Inbox, but no new conversation for this list.${more}`);
    expect(describeServerSearchResult(result({ more: true }), 0, 'Inbox')).toBe(`Nothing new among the newest matches on the server, in Inbox.${more}`);
  });

  // Breaks: a search the server was never asked is reported as an answer.
  it('stays silent for a skipped search', () => {
    expect(describeServerSearchResult(result({ skipped: true }), 0, 'Inbox')).toBeNull();
  });
});

describe('nextServerFolders', () => {
  const folders = ['inbox', 'sent', 'reisen', 'kunden'].map((id) => ({ id }));
  const ids = (list: { id: string }[]) => list.map(({ id }) => id);

  // Breaks: each press of "Search server" asks about the same first folders for
  // ever, and the mail in the last ones is never found.
  it('asks about folders not asked yet, then those with older matches, then those that failed', () => {
    expect(ids(nextServerFolders(folders, new Map()))).toEqual(['inbox', 'sent', 'reisen', 'kunden']);
    const asked = new Map([
      ['inbox', { runs: 1, more: false, failed: false }], ['sent', { runs: 0, more: false, failed: true }], ['reisen', { runs: 1, more: true, failed: false }],
    ]);
    expect(ids(nextServerFolders(folders, asked))).toEqual(['kunden', 'reisen', 'sent']);
  });

  // Breaks: the button does nothing once every folder has been looked at.
  it('starts again when there is nothing left to ask', () => {
    expect(ids(nextServerFolders(folders, new Map(folders.map(({ id }) => [id, { runs: 1, more: false, failed: false }]))))).toEqual(ids(folders));
  });

  // Breaks: a mailbox of 300 folders is searched for minutes by one click.
  it('asks about a limited number of folders at a time', () => {
    const many = Array.from({ length: SERVER_SEARCH_FOLDERS + 5 }, (_, index) => ({ id: `f${index}` }));
    const first = nextServerFolders(many, new Map());
    expect(first).toHaveLength(SERVER_SEARCH_FOLDERS);
    expect(ids(nextServerFolders(many, new Map(first.map(({ id }) => [id, { runs: 1, more: false, failed: false }]))))).toEqual(['f20', 'f21', 'f22', 'f23', 'f24']);
  });
});

describe('describeServerFolders', () => {
  const result = (over: Partial<Parameters<typeof describeServerFolders>[0]> = {}) => ({
    skipped: false, inserted: 0, more: false, found: [], searched: ['Inbox', 'Sent', 'Reisen'], failed: 0, left: 0, place: 'all mail', ...over,
  });

  // Breaks (LT-074): "Nothing more on the server" is said of all mail while only
  // some folders were looked in, or one could not be opened.
  it('names all mail only when all of it was searched', () => {
    expect(describeServerFolders(result(), 0)).toBe('Nothing more on the server, in all mail.');
    expect(describeServerFolders(result({ searched: ['Inbox'], left: 4 }), 0)).toBe('Nothing more on the server, in Inbox. The other 4 folders were not searched there.');
    expect(describeServerFolders(result({ searched: ['Inbox', 'Sent'], left: 1 }), 0)).toBe('Nothing more on the server, in Inbox and Sent. The other folder was not searched there.');
    expect(describeServerFolders(result({ failed: 1 }), 0)).toBe('Nothing more on the server, in 3 folders. 1 folder could not be searched.');
    expect(describeServerFolders(result({ failed: 2, left: 3 }), 0))
      .toBe('Nothing more on the server, in 3 folders. 2 folders could not be searched. The other 3 folders were not searched there.');
  });

  // Breaks: mail is found and nobody is told in which folder it is.
  it('names the folders the mail was found in', () => {
    expect(describeServerFolders(result({ inserted: 2, found: ['Reisen'] }), 2)).toBe('Found 2 more on the server, in Reisen.');
    expect(describeServerFolders(result({ inserted: 2, found: ['Reisen', 'Kunden'], more: true }), 2))
      .toBe('Found 2 more on the server, in Reisen and Kunden. Search the server again for older matches.');
  });

  // Breaks: a search the server was never asked is reported as an answer.
  it('stays silent for a skipped search', () => {
    expect(describeServerFolders(result({ skipped: true, searched: [], left: 4 }), 0)).toBeNull();
  });
});
