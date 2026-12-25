import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseSearchText, searchDay, searchTerm, searchTokens, withoutPlaces } from '../../../../src/utils/search-query';

/**
 * How a typed search is read. Nothing here fails loudly: a filter that is not
 * understood becomes a word no email contains (an empty list), and a filter
 * that is read wrongly lists the wrong mail as if it had matched.
 */

const at = (...parts: [number, number, number, number?, number?, number?]) => Math.floor(new Date(parts[0], parts[1] - 1, ...(parts.slice(2) as [number])).getTime() / 1000);
/** A Wednesday, in the middle of the day. */
const NOW = new Date(2026, 11, 23, 15, 30);
const read = (text: string) => parseSearchText(text, NOW);

describe('dates are whole days on this computer', () => {
  // Breaks: "after 1 December" loses the mail of that morning (the day is read
  // in UTC), or the date is sent off as a question or searched as words.
  it('after: starts with the first second of the day, before: ends with the last', () => {
    expect(read('after:2026-12-01')).toEqual({ dateFrom: at(2026, 12, 1) });
    expect(read('before:2026-12-01')).toEqual({ dateTo: at(2026, 12, 1, 23, 59, 59) });
    expect(read('after:2026-12-01 before:2026-12-01 invoice')).toEqual({
      dateFrom: at(2026, 12, 1), dateTo: at(2026, 12, 1, 23, 59, 59), textQuery: 'invoice',
    });
    expect(read('after:2026/12/1')).toEqual({ dateFrom: at(2026, 12, 1) });
  });

  // Breaks: "newer than a week" cuts the first day in half, or months and years
  // are counted as 30 and 365 days.
  it.each([
    ['newer_than:7d', { dateFrom: at(2026, 12, 16) }],
    ['newer_than:2w', { dateFrom: at(2026, 12, 9) }],
    ['newer_than:1M', { dateFrom: at(2026, 11, 23) }],
    ['older_than:1y', { dateTo: at(2025, 12, 23, 23, 59, 59) }],
    ['older_than:3d', { dateTo: at(2026, 12, 20, 23, 59, 59) }],
  ])('%s counts back from today', (text, expected) => {
    expect(read(text)).toEqual(expected);
  });

  // Breaks: a second date widens the search, or the last one typed silently wins.
  it('two dates on the same side narrow, whichever is typed first', () => {
    expect(read('after:2026-12-01 after:2026-12-10')).toEqual({ dateFrom: at(2026, 12, 10) });
    expect(read('after:2026-12-10 newer_than:30d')).toEqual({ dateFrom: at(2026, 12, 10) });
    expect(read('before:2026-12-10 before:2026-12-01')).toEqual({ dateTo: at(2026, 12, 1, 23, 59, 59) });
  });

  // Breaks: a mistyped date is read as some other day and the list looks right.
  it.each(['after:2026-13-01', 'after:2026-02-30', 'after:01/12/2026', 'after:tomorrow', 'older_than:7', 'older_than:7x', 'newer_than:999999999y'])('%s is no date, so it is text', (text) => {
    expect(read(text)).toEqual({ textQuery: text });
  });

  // Breaks: the range shifts by an hour, and mail of the last hour is lost,
  // when the clocks changed in between.
  // (Node changes its clock with TZ while it runs only off Windows.)
  describe.skipIf(process.platform === 'win32')('across a clock change', () => {
    beforeEach(() => { vi.stubEnv('TZ', 'Europe/Berlin'); });
    afterEach(() => { vi.unstubAllEnvs(); });

    it('still starts and ends at midnight', () => {
      const query = parseSearchText('after:2026-10-25 before:2026-10-25', new Date(2026, 11, 23));
      expect(new Date(query.dateFrom! * 1000).getHours()).toBe(0);
      expect(new Date(query.dateTo! * 1000).getHours()).toBe(23);
      // The day on which Berlin turns the clock back has 25 hours.
      expect(query.dateTo! - query.dateFrom!).toBe(25 * 3600 - 1);
    });
  });
});

describe('a word with a colon that is no filter is text', () => {
  // Breaks: "Re: invoice", a time or a link finds nothing, or the search goes
  // to the AI provider, which nobody asked for.
  it.each(['Re: invoice', '10:30', 'https://example.com/a?b=c', 'mentions:raj', 'is:fun', 'has:cake', 'larger:big', 'larger:-3m', 'larger:1e3', 'larger:1.2.3m', 'larger:.', ':', 'constructor:x', '__proto__:x'])('%s', (text) => {
    expect(read(text)).toEqual({ textQuery: text });
  });

  // Breaks: one unknown word switches off the filters typed beside it.
  it('leaves the filters beside it working', () => {
    expect(read('from:raj Re: is:unread 10:30')).toEqual({ from: 'raj', isUnread: true, textQuery: 'Re: 10:30' });
  });
});

describe('filters', () => {
  // Breaks: a filter from the quick chips, the panel or an old habit is searched as a word.
  it.each([
    ['is:unread', { isUnread: true }], ['is:read', { isUnread: false }], ['is:starred', { isFlagged: true }], ['IS:Flagged', { isFlagged: true }],
    ['is:unlabelled', { noCategory: true }], ['is:unlabeled', { noCategory: true }], ['is:uncategorized', { noCategory: true }], ['has:no-label', { noCategory: true }],
    ['is:important', { tags: ['important'] }],
    ['has:attachment', { hasAttachments: true }], ['has:attachments', { hasAttachments: true }],
    ['from:raj', { from: 'raj' }], ['to:raj@x.example', { to: 'raj@x.example' }], ['cc:raj', { cc: 'raj' }], ['subject:report', { subject: 'report' }],
    ['larger:10m', { sizeMin: 10 * 1024 * 1024 }], ['larger:10MB', { sizeMin: 10 * 1024 * 1024 }], ['smaller:5k', { sizeMax: 5120 }], ['smaller:900', { sizeMax: 900 }],
    ['larger:1.5m', { sizeMin: 1.5 * 1024 * 1024 }], ['smaller:.5MB', { sizeMax: 512 * 1024 }], ['larger:2.k', { sizeMin: 2048 }], ['larger:0.3k', { sizeMin: 307 }],
    ['-draft -old', { doesntHave: 'draft old' }],
    // `in:` and `label:` also name a state of the mail.
    ['in:unread', { isUnread: true }], ['label:read', { isUnread: false }], ['in:starred', { isFlagged: true }],
  ])('%s', (text, expected) => {
    expect(read(text)).toEqual(expected);
  });

  // Breaks: a folder or a name with a space is cut at the space, so another
  // folder is searched and the rest of the name is looked for as a word.
  it('takes a quoted value whole', () => {
    expect(read('in:"Clients/Project X" from:"John Smith" subject:"annual report" tag:"to do" budget')).toEqual({
      labels: ['Clients/Project X'], from: 'John Smith', subject: 'annual report', tags: ['to do'], textQuery: 'budget',
    });
  });

  // Breaks: a second folder or label replaces the first and widens the search.
  it('keeps every folder, label and tag, with the case they were typed in', () => {
    expect(read('in:Sent label:Work tag:VIP is:important')).toEqual({ labels: ['Sent', 'Work'], tags: ['VIP', 'important'] });
  });

  // `tag:` means a TAG, `in:`/`label:` may mean a FOLDER. Breaks: a tag an
  // extension applied is looked for as a folder and not found.
  it('keeps tag: apart from in:', () => {
    expect(read('tag:sent')).toEqual({ tags: ['sent'] });
    expect(read('in:sent')).toEqual({ labels: ['sent'] });
  });

  // Breaks: a filter that is still being typed searches for the word "from:".
  it('ignores a filter with nothing after it, unless it is all there is', () => {
    expect(read('tag: netflix from:')).toEqual({ textQuery: 'netflix' });
    expect(read('subject:"" netflix')).toEqual({ textQuery: 'netflix' });
    expect(read(' tag: ')).toEqual({ textQuery: 'tag:' });
  });

  // Breaks: a quote that was never closed swallows the rest of the search.
  it('reads an open quote as text', () => {
    expect(read('subject:"annual report')).toEqual({ subject: '"annual', textQuery: 'report' });
    expect(read('- "annual report"')).toEqual({ textQuery: '- "annual report"' });
  });
});

describe('writing a search', () => {
  // Breaks: what the panel writes is not what the parser reads back.
  it('quotes a value with a space, and reads it back', () => {
    expect(searchTerm('in', 'Project X')).toBe('in:"Project X"');
    expect(searchTerm('in', 'INBOX/Work')).toBe('in:INBOX/Work');
    expect(read(searchTerm('subject', 'the "big" one'))).toEqual({ subject: 'the big one' });
  });

  // Breaks: choosing another range beside the box leaves the old in: in the
  // query, which wins, so the choice does nothing.
  it('takes out only the words that named a place', () => {
    expect(withoutPlaces('in:sent label:Work subject:"annual report" invoice in:sent', ['sent'])).toBe('label:Work subject:"annual report" invoice');
    expect(withoutPlaces('from:sent in:"Project X"', ['Project X'])).toBe('from:sent');
    expect(withoutPlaces('in:sent', ['sent'])).toBe('');
  });

  it('splits on any space', () => {
    expect(searchTokens('  a\tin:"b c"  ')).toEqual([{ raw: 'a', key: null, value: 'a' }, { raw: 'in:"b c"', key: 'in', value: 'b c' }]);
    expect(searchTokens('')).toEqual([]);
  });

  // Breaks: the date menu starts from a day that does not exist.
  it('reads a day or says it is none', () => {
    expect(searchDay('2026-12-01')).toEqual(new Date(2026, 11, 1));
    expect(searchDay('2026-02-30')).toBeNull();
    expect(searchDay('')).toBeNull();
  });
});
