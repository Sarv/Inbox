/**
 * What one invitation may cost. Reading it runs on the main process, so a
 * stranger's email that makes the app look up hundreds of meetings one by one
 * freezes every window. Work is counted here, never timed.
 */
import Database from 'better-sqlite3';
import ICAL from 'ical.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../electron/services/core-db', () => ({ getCoreDb: () => { throw new Error('Use an isolated calendar database.'); } }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ registryAccountEmail: vi.fn() }));
vi.mock('../../../../electron/shared', () => ({ findStorageForEmail: vi.fn(), getAccountIdForStorage: vi.fn(), getAllAccountRuntimes: vi.fn(() => []), getMainWindow: vi.fn(), getSyncEngineFor: vi.fn() }));

import { CalendarMailSync, type CalendarMailTarget } from '../../../../electron/services/calendar-mail-sync';
import { CalendarInvitationValidationError, LocalCalendarInvitationService } from '../../../../electron/services/local-calendar-invitations';
import { expandLocalEvent, meetingsAt } from '../../../../electron/services/local-calendar-recurrence';
import { LocalCalendarService } from '../../../../electron/services/local-calendar-service';
import type { LocalCalendarEvent } from '../../../../src/types/local-calendar';
import { invitationIcs, type InvitationIcsOptions } from '../../../helpers/invitation-ics';

const NOW = Date.parse('2026-01-05T08:00Z');
const FIRST = Date.parse('2026-01-06T10:00Z');
const DAY = 86_400_000;
const times = ['DTSTART:20260106T100000Z', 'DTEND:20260106T110000Z'];
/** The meeting `n` days after the first one, as iCalendar writes its start. */
const day = (n: number) => `${new Date(FIRST + n * DAY).toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`;
const leftOut = (count: number) => Array.from({ length: count }, (_, index) => `EXDATE:${day(index)}`);
const daily = (options: InvitationIcsOptions = {}): InvitationIcsOptions => ({ times, ...options, extra: ['RRULE:FREQ=DAILY', ...options.extra ?? []] });
/** `count` meetings of the series, each an hour later. */
const changes = (count: number, sequence: number): InvitationIcsOptions[] => Array.from({ length: count }, (_, index) => ({ sequence, times: [`DTSTART:${day(index).replace('T10', 'T11')}`, `DTEND:${day(index).replace('T10', 'T12')}`], extra: [`RECURRENCE-ID:${day(index)}`] }));

let db: Database.Database;
let calendar: LocalCalendarService;
let invitations: LocalCalendarInvitationService;
const ingest = (emailId: string, text: string) => invitations.ingest({ accountId: 'a', accountEmail: 'me@example.com', fromAddress: 'organizer@example.com', emailId, ics: text });
/** What reading `run` cost: dates converted to a time zone, reads of the whole calendar, iCalendar texts parsed. */
function workOf(run: () => unknown): { dates: number; reads: number; parsed: number } {
  const dates = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
  const reads = vi.spyOn(LocalCalendarService.prototype as unknown as { events: () => LocalCalendarEvent[] }, 'events');
  const parsed = vi.spyOn(ICAL, 'parse');
  try { run(); return { dates: dates.mock.calls.length, reads: reads.mock.calls.length, parsed: parsed.mock.calls.length }; }
  finally { dates.mockRestore(); reads.mockRestore(); parsed.mockRestore(); }
}
beforeEach(() => {
  db = new Database(':memory:'); calendar = new LocalCalendarService(db, () => NOW); invitations = new LocalCalendarInvitationService(db, () => NOW);
  calendar.savePreferences({ ...calendar.getPreferences(), timeZone: 'UTC' });
});
afterEach(() => db.close());

describe('looking meetings up in a series', () => {
  const series = (recurrence: LocalCalendarEvent['recurrence']): LocalCalendarEvent => ({ id: 's', calendarId: 'c', title: 'Daily', description: '', location: '', startMs: FIRST, endMs: FIRST + 3_600_000, timeZone: 'UTC', allDay: false, busy: true, status: 'confirmed', reminderMinutes: null, updatedAt: NOW, recurrence });
  // Breaks: an update with many changed meetings freezes the app: a counted series was walked from its first day for each of them.
  it.each([
    ['counted', { frequency: 'daily' as const, interval: 1, count: 1500 }],
    ['open-ended', { frequency: 'daily' as const, interval: 1 }],
  ])('walks a series once for all of them (%s)', (_name, rule) => {
    const wanted = Array.from({ length: 700 }, (_, index) => FIRST + index * 2 * DAY);
    const budget = { remaining: 1_500 };
    expect(meetingsAt(series(rule), [...wanted, FIRST + 1], budget)).toEqual(new Set(wanted));
    expect(budget.remaining).toBeGreaterThan(0);
  });
  // Breaks: meetings years apart cost a walk over every day between them.
  it('does not walk the years between far apart meetings of an open-ended series', () => {
    const budget = { remaining: 60 };
    const wanted = [0, 3_650, 7_300].map(days => FIRST + days * DAY);
    expect(meetingsAt(series({ frequency: 'daily', interval: 1 }), wanted, budget)).toEqual(new Set(wanted));
  });
  it('finds nothing in an event that does not repeat, and refuses a walk over the limit with its own code', () => {
    expect(meetingsAt(series(undefined), [FIRST])).toEqual(new Set());
    const refused = () => meetingsAt(series({ frequency: 'daily', interval: 1, count: 1500 }), [FIRST + 1000 * DAY], { remaining: 100 });
    expect(refused).toThrow(expect.objectContaining({ code: 'SERIES_TOO_LONG' }));
    // The calendar view keeps its own limit on a range.
    expect(() => expandLocalEvent(series(undefined), { startMs: 0, endMs: 401 * DAY })).toThrow('at most 400 days');
  });
});

describe('an update of a long series', () => {
  // Breaks: 199 changed meetings in one email hold up every window for seconds.
  it('costs hardly more with 199 changed meetings than with 5', () => {
    ingest('series', invitationIcs(daily({ extra: leftOut(1_500) })));
    const few = workOf(() => ingest('few', invitationIcs(daily({ sequence: 1, extra: leftOut(1_500) }), changes(5, 1))));
    const many = workOf(() => ingest('many', invitationIcs(daily({ sequence: 2, extra: leftOut(1_500) }), changes(199, 2))));
    expect(calendar.snapshot({ startMs: FIRST, endMs: FIRST + 300 * DAY }).occurrences).toHaveLength(199);
    expect(many.reads).toBe(few.reads);
    // Each changed meeting is parsed once by itself; the saved series once for all of them.
    expect(many.parsed - 199).toBe(few.parsed - 5);
    // The 1,500 dates left out are looked up a handful of times, not once per change.
    expect(few.dates).toBeLessThan(1_500 * 12);
    expect(many.dates).toBeLessThan(few.dates * 2);
  });
  // Breaks: the same, for an email whose series is old news and whose changes are not.
  it('costs the same when only the changes in it are new', () => {
    ingest('series', invitationIcs(daily({ sequence: 1, extra: leftOut(1_500) })));
    const older = (count: number, sequence: number) => invitationIcs(daily({ extra: leftOut(1_500) }), changes(count, sequence));
    const few = workOf(() => ingest('few', older(5, 2)));
    const many = workOf(() => ingest('many', older(199, 3)));
    expect(calendar.snapshot({ startMs: FIRST, endMs: FIRST + 300 * DAY }).occurrences).toHaveLength(199);
    expect(many.reads).toBe(few.reads);
    expect(many.parsed - 199).toBe(few.parsed - 5);
    expect(many.dates).toBeLessThan(few.dates * 2);
  });
  // Breaks: a series that arrives after two hundred emails about its meetings, or is cancelled then, reads the whole calendar for each.
  it('takes in or cancels many single meetings at once', () => {
    const single = (uid: string) => changes(40, 1).forEach((change, index) => ingest(`${uid}-${index}`, invitationIcs({ ...change, uid })));
    single('one'); single('two');
    expect(workOf(() => ingest('series', invitationIcs(daily({ uid: 'one' })))).reads).toBeLessThan(10);
    expect(workOf(() => ingest('cancel', invitationIcs(daily({ uid: 'two', method: 'CANCEL', sequence: 2 })))).reads).toBeLessThan(10);
    const shown = calendar.snapshot({ startMs: FIRST, endMs: FIRST + 40 * DAY }).occurrences;
    expect(shown.filter(item => item.event.status === 'cancelled')).toHaveLength(40);
    expect(shown.filter(item => item.event.status === 'tentative')).toHaveLength(40);
  });
});

describe('an invitation that asks for too much', () => {
  const changed = vi.fn();
  const queue = (ics: string) => new CalendarMailSync({ database: () => db, changed, clock: () => NOW, ingest: input => invitations.ingest(input), resolve: async (_account, id) => ({ accountEmail: 'me@example.com', folder: { path: 'INBOX' }, fetchIcs: async () => null, storeIcs: async () => {},
    email: { id, folderId: 'inbox', fromAddress: 'organizer@example.com', calendarIcs: ics, tags: '', uid: 1 } as CalendarMailTarget['email'] }) });
  const read = async (ics: string) => { const sync = queue(ics); sync.enqueue('a', 'hostile'); await sync.drain(); return (db.prepare('SELECT state FROM local_calendar_mail_work').get() as { state: string }).state; };
  const mark = () => [...invitations.eventSources().values()][0]?.unreadChange;
  const starts = () => calendar.snapshot({ startMs: FIRST, endMs: FIRST + 3 * DAY }).occurrences.map(item => (item.startMs - FIRST) / DAY);
  beforeEach(() => changed.mockReset());

  // Breaks: such an email is tried again every half hour, for ever, and holds up the app each time.
  it.each([
    ['a series of 124 years', { extra: ['RRULE:FREQ=MONTHLY;COUNT=1500', 'EXDATE:21500106T100000Z'] }],
    ['more dates left out than can be saved', { extra: ['RRULE:FREQ=DAILY', ...leftOut(2_001)] }],
  ])('is refused once and for all, and the saved meeting says so (%s)', async (_name, options) => {
    ingest('series', invitationIcs(daily()));
    expect(await read(invitationIcs({ sequence: 1, times, ...options }))).toBe('ignored');
    expect(starts()).toEqual([0, 1, 2]);
    expect(mark()).toEqual({ emailId: 'hostile', single: false });
    expect(changed).toHaveBeenCalledOnce();
  });
  // Breaks: two thousand dates are looked up although the invitation can never be saved.
  it('is refused for its number of dates before any is looked up', () => {
    const work = workOf(() => { expect(() => ingest('hostile', invitationIcs(daily({ extra: leftOut(2_001) })))).toThrow('too many changed occurrences'); });
    expect(work.dates).toBeLessThan(50);
  });
  // Breaks: dates left out and meetings changed are each within the limit but not together, and the email comes round for ever.
  it('is refused for good when only both together are too many', async () => {
    ingest('series', invitationIcs(daily()));
    const text = invitationIcs(daily({ sequence: 1, extra: leftOut(1_999) }), Array.from({ length: 3 }, (_, index) => ({ sequence: 1, times, extra: [`RECURRENCE-ID:${day(2_100 + index)}`, 'STATUS:CANCELLED'] })));
    expect(await read(text)).toBe('ignored');
    expect(starts()).toEqual([0, 1, 2]);
  });
  // Breaks: an invitation is given up although only the calendar to put it in is missing.
  it('is not mistaken for one that cannot be saved yet', async () => {
    calendar.deleteCalendar(calendar.getCalendars()[0]!.id);
    expect(await read(invitationIcs(daily()))).toBe('pending');
  });
  // Breaks: marking the meeting fails on the very series that is too long, and the refusal is lost with it.
  it('still refuses when the saved series is itself too long to look in', () => {
    const { event } = ingest('series', invitationIcs({ times, extra: ['RRULE:FREQ=MONTHLY;COUNT=1500'] }));
    const row = db.prepare('SELECT data FROM local_calendar_events WHERE id=?').get(event!.id) as { data: string };
    db.prepare('UPDATE local_calendar_events SET data=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(row.data), recurrence: { frequency: 'monthly', interval: 100, count: 1500 } }), event!.id);
    const unreadable = invitationIcs({ sequence: 1, times: ['DTSTART:99000106T150000Z', 'DTEND:99000106T160000Z'], extra: ['RECURRENCE-ID:99000106T100000Z', 'TRANSP:SOMETIMES'] });
    let error: unknown;
    try { ingest('odd', unreadable); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(CalendarInvitationValidationError);
    expect(error).toMatchObject({ marked: true });
    expect(mark()).toEqual({ emailId: 'odd', single: true });
  });
});
