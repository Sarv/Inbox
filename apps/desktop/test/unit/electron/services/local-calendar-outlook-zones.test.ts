/** Meetings from Outlook and Exchange whose time zone has a name of its own (audit CAL-D4). */
import Database from 'better-sqlite3';
import ICAL from 'ical.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../electron/services/core-db', () => ({ getCoreDb: () => { throw new Error('Use an isolated calendar database.'); } }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ registryAccountEmail: vi.fn() }));
vi.mock('../../../../electron/shared', () => ({ findStorageForEmail: vi.fn(), getAccountIdForStorage: vi.fn(), getAllAccountRuntimes: vi.fn(() => []), getMainWindow: vi.fn(), getSyncEngineFor: vi.fn() }));

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { CalendarMailSync, type CalendarMailTarget } from '../../../../electron/services/calendar-mail-sync';
import { parseLocalCalendarIcs } from '../../../../electron/services/local-calendar-ics';
import { LocalCalendarInvitationService } from '../../../../electron/services/local-calendar-invitations';
import { calendarRefusalCode } from '../../../../electron/services/local-calendar-refusals';
import { LocalCalendarService } from '../../../../electron/services/local-calendar-service';
import { EU_RULES, invitationIcs, zoneRules, type InvitationIcsOptions } from '../../../helpers/invitation-ics';

const NOW = Date.parse('2026-01-05T08:00Z');
const range = { startMs: Date.parse('2026-01-05T00:00Z'), endMs: Date.parse('2026-02-05T00:00Z') };
const CUSTOM = 'Customized Time Zone';
const LISTED = '(UTC+05:30) Chennai, Kolkata, Mumbai, New Delhi';
const INDIA = zoneRules(CUSTOM, [{ from: '+0530', to: '+0530' }]);
const ODD = zoneRules(CUSTOM, [{ from: '+0420', to: '+0420' }]);
let db: Database.Database;
let calendar: LocalCalendarService;
let invitations: LocalCalendarInvitationService;
beforeEach(() => {
  db = new Database(':memory:'); calendar = new LocalCalendarService(db, () => NOW); invitations = new LocalCalendarInvitationService(db, () => NOW);
  calendar.savePreferences({ ...calendar.getPreferences(), timeZone: 'Asia/Kolkata' });
});
afterEach(() => { vi.restoreAllMocks(); db.close(); });

const times = (tzid: string, start = '20260106T110000', end = '20260106T113000') => [`DTSTART;TZID="${tzid}":${start}`, `DTEND;TZID="${tzid}":${end}`];
const ingest = (emailId: string, ics: string) => invitations.ingest({ accountId: 'a', accountEmail: 'me@example.com', fromAddress: 'organizer@example.com', emailId, ics });
const starts = () => calendar.snapshot(range).occurrences.map(item => new Date(item.startMs).toISOString().slice(5, 16));
const replyTo = (emailId: string) => {
  const reply = invitations.prepareResponse({ accountId: 'a', emailId, response: 'accepted' });
  return new ICAL.Component(ICAL.parse(reply.replyIcs)).getFirstSubcomponent('vevent')!;
};
/** Zones that keep three hours ahead of UTC until late in the second year: each has to be compared to the end. */
const lateZones = (total: number) => Array.from({ length: total }, (_, index) => zoneRules(`Zone ${index}`, [{ from: '+0300', to: '+0310', start: `202711${10 + index % 20}T100000` }])).flat();
/** How often a time was put on a zone's clock, which is what reading a zone costs. Counted, not timed. */
const clockReadings = () => { const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts'); return () => spy.mock.calls.length; };
const codeOf = (run: () => unknown) => { try { run(); } catch (error) { return calendarRefusalCode(error); } throw new Error('Expected a refusal'); };

describe('an invitation in a zone only its own rules explain', () => {
  // Breaks: the meeting is not on the calendar at all, and nothing says so.
  it.each([
    ['a customized zone', CUSTOM, INDIA],
    ['the name in Outlook\'s list, with rules', LISTED, zoneRules(LISTED, [{ from: '+0530', to: '+0530' }])],
    ['the name in Outlook\'s list, without rules', LISTED, []],
  ])('is added at the right instant and can be answered (%s)', (_what, tzid, header) => {
    expect(ingest('one', invitationIcs({ times: times(tzid) }, [], header)).status).toBe('added');
    expect(starts()).toEqual(['01-06T05:30']);
    expect(calendar.snapshot(range).occurrences[0]!.event.timeZone).toBe('Asia/Kolkata');
    // Breaks: the organizer gets an answer for another time than the one they asked about.
    expect((replyTo('one').getFirstPropertyValue('dtstart') as InstanceType<typeof ICAL.Time>).toJSDate().toISOString()).toBe('2026-01-06T05:30:00.000Z');
  });

  // Breaks: a meeting in a zone no country uses is refused although its instant is certain.
  it('is stored at its instant when no zone keeps that time', () => {
    ingest('odd', invitationIcs({ times: times(CUSTOM) }, [], ODD));
    expect(starts()).toEqual(['01-06T06:40']);
    expect((replyTo('odd').getFirstPropertyValue('dtstart') as InstanceType<typeof ICAL.Time>).toJSDate().toISOString()).toBe('2026-01-06T06:40:00.000Z');
  });

  // Breaks: a series, or the one meeting of it the organizer moved, stays at the wrong time.
  it('works for a series and for one meeting that moves', () => {
    const series: InvitationIcsOptions = { times: times(CUSTOM), extra: ['RRULE:FREQ=WEEKLY;BYDAY=TU'] };
    expect(ingest('series', invitationIcs(series, [], INDIA)).status).toBe('added');
    expect(starts()).toEqual(['01-06T05:30', '01-13T05:30', '01-20T05:30', '01-27T05:30', '02-03T05:30']);
    expect(ingest('moved', invitationIcs({ sequence: 1, times: times(CUSTOM, '20260113T150000', '20260113T153000'), extra: [`RECURRENCE-ID;TZID=${CUSTOM}:20260113T110000`] }, [], INDIA)).status).toBe('updated');
    expect(starts().slice(0, 3)).toEqual(['01-06T05:30', '01-13T09:30', '01-20T05:30']);
  });

  // Breaks: a guess puts a meeting at the wrong time without a word.
  it('is refused without rules, and as a series no zone fits', () => {
    expect(codeOf(() => ingest('x', invitationIcs({ times: times(CUSTOM) })))).toBe('TIME_ZONE_UNKNOWN');
    expect(codeOf(() => ingest('x', invitationIcs({ times: times(CUSTOM), extra: ['RRULE:FREQ=WEEKLY;BYDAY=TU'] }, [], ODD)))).toBe('TIME_ZONE_UNKNOWN');
    expect(starts()).toEqual([]);
  });

  // Breaks: one email, read as it arrives, holds up the whole app for minutes.
  it('is refused after a fixed amount of work when it describes hundreds of zones', () => {
    const readings = clockReadings();
    const extra = ['RRULE:FREQ=WEEKLY;BYDAY=TU', ...Array.from({ length: 300 }, (_, index) => `EXDATE;TZID=Zone ${index}:20260113T110000`)];
    expect(codeOf(() => ingest('x', invitationIcs({ times: times(CUSTOM), extra }, [], [...INDIA, ...lateZones(300)])))).toBe('TIME_ZONE_UNKNOWN');
    expect(readings()).toBeLessThan(45_000);
    // A list of dates that can never be saved is refused before any of them is looked at.
    const before = readings();
    const dates = `EXDATE;TZID=${CUSTOM}:${Array.from({ length: 2001 }, (_, index) => `20260113T${10 + index % 10}${String(index % 60).padStart(2, '0')}00`).join(',')}`;
    expect(codeOf(() => ingest('x', invitationIcs({ times: times(CUSTOM), extra: ['RRULE:FREQ=WEEKLY;BYDAY=TU', dates] }, [], INDIA)))).toBe('SERIES_TOO_MANY_CHANGES');
    expect(readings() - before).toBeLessThan(100);
    expect(starts()).toEqual([]);
  }, heavyTestTimeout(700));

  // Breaks: a meeting the version before this one refused for its zone is never put on the calendar.
  it.each([4, 5])('is read again after an update when reader %i refused it', async version => {
    const work = () => new CalendarMailSync({ database: () => db, changed: vi.fn(), clock: () => NOW, ingest: input => invitations.ingest(input), resolve: async (_account, id) => ({ accountEmail: 'me@example.com', folder: { path: 'INBOX' }, fetchIcs: async () => null, storeIcs: async () => {},
      email: { id, folderId: 'inbox', fromAddress: 'organizer@example.com', calendarIcs: invitationIcs({ times: times(CUSTOM) }, [], INDIA), tags: '', uid: 1 } as CalendarMailTarget['email'] }) });
    work().enqueue('a', 'one');
    db.prepare("UPDATE local_calendar_mail_work SET state='ignored',attempts=1,reader_version=?").run(version);
    await work().drain();
    expect(starts()).toEqual(['01-06T05:30']);
    expect(db.prepare('SELECT state,reader_version AS version FROM local_calendar_mail_work').get()).toMatchObject({ state: 'done' });
    // Only once: a mail this reader refuses is not read again at every start.
    db.prepare("UPDATE local_calendar_mail_work SET state='ignored'").run();
    const again = vi.fn(async () => null);
    await new CalendarMailSync({ database: () => db, changed: vi.fn(), clock: () => NOW, ingest: vi.fn(), resolve: again }).drain();
    expect(again).not.toHaveBeenCalled();
  });

  // Breaks: a zone description nothing in the message uses stops the invitation.
  it('does not mind an unknown zone nothing is in', () => {
    expect(ingest('one', invitationIcs({}, [], zoneRules('Moon/Base', []))).status).toBe('added');
  });
});

describe('a calendar file with such zones', () => {
  const file = (header: string[], ...events: string[][]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Fixture//EN', ...header, ...events.flat(), 'END:VCALENDAR'].join('\r\n');
  const event = (uid: string, lines: string[]) => ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${uid}`, ...lines, 'END:VEVENT'];
  const load = (text: string) => calendar.importIcs({ calendarId: calendar.getCalendars()[0]!.id, text });

  // Breaks: every event of an exported Outlook calendar is left out.
  it('imports them, and names only the one nobody can place', () => {
    const result = load(file([...INDIA, ...zoneRules('Weird', [{ from: '+0420', to: '+0420' }])],
      event('One', times(CUSTOM)), event('Weekly', [...times(CUSTOM, '20260107T110000', '20260107T113000'), 'RRULE:FREQ=WEEKLY;COUNT=2', `EXDATE;TZID=${CUSTOM}:20260114T110000`]),
      event('Odd', times('Weird')), event('No rules', times('Moon/Base'))));
    expect(result).toMatchObject({ imported: 3, skipped: [{ title: 'No rules' }] });
    expect(starts()).toEqual(['01-06T05:30', '01-06T06:40', '01-07T05:30']);
  });

  // Breaks: a large calendar the user chose is read with the small allowance of an email, and most of it left out.
  it('has more work to spend than an invitation', () => {
    const weekly = (uid: string, tzid: string) => event(uid, [...times(tzid), 'RRULE:FREQ=WEEKLY;COUNT=2']);
    const readings = clockReadings();
    const result = load(file([...lateZones(4), ...INDIA], ...[0, 1, 2, 3].map(index => weekly(`Late ${index}`, `Zone ${index}`)), event('After them', [...times(CUSTOM), 'RRULE:FREQ=WEEKLY'])));
    expect(readings()).toBeGreaterThan(45_000);
    expect(result.imported).toBe(5);
    expect(result.skipped).toBeUndefined();
  }, heavyTestTimeout(700));

  // Breaks: a calendar that names its own zone the Windows way, or not at all, is refused whole.
  it.each([['India Standard Time', 'Asia/Calcutta'], ['Moon/Base', 'UTC']])('reads whole days in a calendar whose zone is %s', (zone, timeZone) => {
    const [read] = parseLocalCalendarIcs(file([`X-WR-TIMEZONE:${zone}`], event('Day', ['DTSTART;VALUE=DATE:20260106', 'DTEND;VALUE=DATE:20260107'])), 'c', NOW, 'UTC');
    expect(read!.event).toMatchObject({ allDay: true, timeZone });
  });

  it('keeps the summer time of the file', () => {
    load(file(zoneRules(CUSTOM, EU_RULES), event('Weekly', [...times(CUSTOM, '20260323T100000', '20260323T110000'), 'RRULE:FREQ=WEEKLY;COUNT=2'])));
    expect(calendar.snapshot({ startMs: Date.parse('2026-03-20T00:00Z'), endMs: Date.parse('2026-04-10T00:00Z') }).occurrences.map(item => new Date(item.startMs).toISOString().slice(5, 16))).toEqual(['03-23T09:00', '03-30T08:00']);
  });
});
