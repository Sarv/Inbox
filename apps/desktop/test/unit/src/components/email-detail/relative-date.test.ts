import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { formatFullDate, formatRelativeDate } from '../../../../../src/components/email-detail/utils';

/**
 * The date at the head of every opened message.
 *
 * What breaks if this file goes red: shortly after midnight a mail that came
 * minutes ago is called "1 day ago", or the reader does not say at what time
 * anything older than today was sent.
 */
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 24, 1, 54)); });
afterEach(() => { vi.useRealTimers(); });

const at = (...parts: [number, number, number, number, number]) => new Date(...parts).getTime() / 1000;

describe('formatRelativeDate', () => {
  it.each([
    ['this minute', at(2026, 11, 24, 1, 54), '1:54 AM (just now)'],
    ['minutes ago', at(2026, 11, 24, 1, 47), '1:47 AM (7 min ago)'],
    ['an hour ago', at(2026, 11, 24, 0, 54), '12:54 AM (1 hr ago)'],
    // THE regression (S7-26, 5-39): "Dec 23 (1 day ago)" for a mail three hours old.
    ['before midnight, hours ago', at(2026, 11, 23, 22, 59), '10:59 PM yesterday (2 hr 55 min ago)'],
    ['before midnight, a day less a minute ago', at(2026, 11, 23, 1, 55), '1:55 AM yesterday (23 hr 59 min ago)'],
    // THE regression (R-22): no time at all for a mail that is not from today.
    ['a day ago', at(2026, 11, 23, 1, 54), 'Dec 23, 1:54 AM (1 day ago)'],
    ['nine days ago', at(2026, 11, 15, 16, 5), 'Dec 15, 4:05 PM (9 days ago)'],
    ['thirty days ago', at(2026, 10, 24, 16, 5), 'Nov 24, 4:05 PM (30 days ago)'],
    ['older', at(2026, 10, 23, 16, 5), 'Nov 23, 2026'],
    // Breaks: a sender whose clock is wrong: "(-1 days ago)".
    ['later today', at(2026, 11, 24, 3, 0), '3:00 AM (just now)'],
    ['tomorrow', at(2026, 11, 25, 9, 0), 'Dec 25, 2026'],
  ])('%s', (_when, timestamp, shown) => {
    expect(formatRelativeDate(timestamp)).toBe(shown);
  });

  // Breaks: the tooltip and "Show details" say when a mail was sent in two ways, or without the year.
  it('has the whole date beside it', () => {
    expect(formatFullDate(at(2026, 11, 15, 16, 5))).toBe('Tuesday, December 15, 2026 at 4:05 PM');
  });
});
