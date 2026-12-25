/**
 * Series whose rule names the first day of the week, as Google and Outlook
 * write every one for a user whose week starts on Sunday (audit calendar-2).
 * The two shapes are written by hand after the published formats.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../electron/services/core-db', () => ({ getCoreDb: () => { throw new Error('Use an isolated calendar database.'); } }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ registryAccountEmail: vi.fn() }));
vi.mock('../../../../electron/shared', () => ({ findStorageForEmail: vi.fn(), getAccountIdForStorage: vi.fn(), getAllAccountRuntimes: vi.fn(() => []), getMainWindow: vi.fn(), getSyncEngineFor: vi.fn() }));

import { CalendarMailSync, type CalendarMailTarget } from '../../../../electron/services/calendar-mail-sync';
import { LocalCalendarInvitationService } from '../../../../electron/services/local-calendar-invitations';
import { validateRecurrence } from '../../../../electron/services/local-calendar-model';
import { LocalCalendarService } from '../../../../electron/services/local-calendar-service';
import { currentTimeZoneName } from '../../../../src/utils/time-zone-names';
import { googleInvitation, invitationIcs, outlookInvitation } from '../../../helpers/invitation-ics';

const NOW = Date.parse('2026-01-05T08:00Z');
const range = { startMs: Date.parse('2026-01-05T00:00Z'), endMs: Date.parse('2026-03-01T00:00Z') };
let db: Database.Database;
let calendar: LocalCalendarService;
let invitations: LocalCalendarInvitationService;
const ingest = (emailId: string, ics: string, extra = {}) => invitations.ingest({ accountId: 'a', accountEmail: 'me@example.com', fromAddress: 'organizer@example.com', emailId, ics, ...extra });
const starts = () => calendar.snapshot(range).occurrences.map(item => new Date(item.startMs).toISOString().slice(0, 16));
const weekly = (rule: string, uid = 'series') => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', `UID:${uid}`, 'SUMMARY:Series', 'DTSTART:20260106T100000Z', 'DTEND:20260106T110000Z', `RRULE:${rule}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');

beforeEach(() => {
  db = new Database(':memory:'); calendar = new LocalCalendarService(db, () => NOW); invitations = new LocalCalendarInvitationService(db, () => NOW);
  calendar.savePreferences({ ...calendar.getPreferences(), timeZone: 'Asia/Kolkata' });
});
afterEach(() => db.close());

describe('a series whose week starts on Sunday', () => {
  // Breaks: a colleague's weekly meeting is never in the calendar, and nothing says so.
  it.each([['Google', googleInvitation()], ['Outlook', outlookInvitation()]])('reads the %s invitation', (_name, ics) => {
    expect(ingest('invite', ics).status).toBe('added');
    expect(starts().slice(0, 3)).toEqual(['2026-01-06T05:30', '2026-01-13T05:30', '2026-01-20T05:30']);
    const [event] = calendar.getEvents().values();
    expect(event).toMatchObject({ title: 'Weekly review', recurrence: { frequency: 'weekly', interval: 1, weekDays: [2] } });
    // Outlook's Windows zone name maps to the older name of the same zone.
    expect(currentTimeZoneName(event!.timeZone)).toBe('Asia/Kolkata');
    // It changes nothing on a weekly rule, so it is not kept.
    expect(event!.recurrence).not.toHaveProperty('weekStart');
  });

  // Breaks: a meeting every second week on Tuesday and Sunday is shown in the wrong weeks (the example of RFC 5545, 3.3.10).
  it('counts every second week from the day the rule names', () => {
    ingest('sunday', googleInvitation({ rule: 'FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=SU' }));
    expect(starts()).toEqual(['2026-01-06T05:30', '2026-01-18T05:30', '2026-01-20T05:30', '2026-02-01T05:30']);
  });
  it('counts them from Monday when the rule does not say', () => {
    ingest('monday', googleInvitation({ rule: 'FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU' }));
    expect(starts()).toEqual(['2026-01-06T05:30', '2026-01-11T05:30', '2026-01-20T05:30', '2026-01-25T05:30']);
  });

  // Breaks: a daily or monthly meeting is refused, or a saved series carries a setting that means nothing.
  it.each(['FREQ=DAILY;WKST=SU', 'FREQ=MONTHLY;WKST=SU;BYMONTHDAY=6', 'FREQ=WEEKLY;INTERVAL=2;WKST=MO', 'FREQ=WEEKLY;INTERVAL=2'])('keeps no week start for %s', rule => {
    calendar.importIcs({ calendarId: calendar.getCalendars()[0]!.id, text: weekly(rule) });
    expect([...calendar.getEvents().values()][0]!.recurrence).not.toHaveProperty('weekStart');
  });

  // Breaks: exporting and importing a calendar moves the meeting to other weeks.
  it('survives an export and an import', () => {
    const id = calendar.getCalendars()[0]!.id;
    calendar.importIcs({ calendarId: id, text: weekly('FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=SU') });
    const before = starts(); const { text } = calendar.exportIcs({ calendarId: id });
    expect(text).toContain('WKST=SU');
    const other = calendar.saveCalendar({ name: 'Copy', color: '#16a34a', visible: true, blocksAvailability: true, isDefault: false });
    calendar.deleteEvent({ id: [...calendar.getEvents().keys()][0]! });
    calendar.importIcs({ calendarId: other.id, text });
    expect(starts()).toEqual(before);
  });

  it('refuses a first day that is not a day', () => {
    expect(() => validateRecurrence({ frequency: 'weekly', interval: 2, weekStart: 7 }, '2026-01-06')).toThrow('First day of the week');
  });
});

describe('reading refused invitations again', () => {
  const mail = new Map<string, string>();
  const sync = () => new CalendarMailSync({ database: () => db, changed: vi.fn(), clock: () => NOW, ingest: input => invitations.ingest(input),
    resolve: async (_account, id) => ({ accountEmail: 'me@example.com', folder: { path: 'INBOX' }, fetchIcs: async () => null, storeIcs: async () => {},
      email: { id, folderId: 'inbox', fromAddress: 'organizer@example.com', calendarIcs: mail.get(id), tags: '', uid: 1 } as CalendarMailTarget['email'] }) });
  /** The mail as the previous version left it: read once, refused for good. */
  const refusedBefore = (...ids: string[]) => { for (const id of ids) db.prepare("INSERT INTO local_calendar_mail_work(account_id,email_id,state,attempts,reader_version) VALUES ('a',?,'ignored',1,3) ON CONFLICT DO UPDATE SET state='ignored',reader_version=3").run(id); };

  // Breaks: only invitations that arrive after the update are read; the ones already missed stay missing.
  it('adds a meeting the previous version refused, once', async () => {
    sync().enqueue('a', 'other'); mail.set('other', 'BEGIN:VCALENDAR\r\nEND:VCALENDAR');
    refusedBefore('invite', 'other'); mail.set('invite', googleInvitation());
    await sync().drain();
    expect(starts()[0]).toBe('2026-01-06T05:30');
    expect(db.prepare('SELECT email_id, state FROM local_calendar_mail_work ORDER BY email_id').all()).toEqual([{ email_id: 'invite', state: 'done' }, { email_id: 'other', state: 'ignored' }]);
    // The next start of the app reads neither again.
    await sync().drain();
    expect(db.prepare("SELECT count(*) AS n FROM local_calendar_mail_work WHERE state='pending'").get()).toEqual({ n: 0 });
  });

  // Breaks: a meeting the user deleted comes back because an old update of it can be read now.
  it('does not bring back a meeting the user deleted, but a new update still does what it did', async () => {
    const plain = { uid: 'plain', times: ['DTSTART:20260106T100000Z', 'DTEND:20260106T110000Z'] };
    ingest('first', invitationIcs(plain));
    sync().enqueue('a', 'refused-update');
    refusedBefore('refused-update'); mail.set('refused-update', invitationIcs({ ...plain, sequence: 1, extra: ['RRULE:FREQ=WEEKLY;WKST=SU'] }));
    calendar.deleteEvent({ id: [...calendar.getEvents().keys()][0]! });
    await sync().drain();
    expect(starts()).toEqual([]);
    expect(db.prepare("SELECT state FROM local_calendar_mail_work WHERE email_id='refused-update'").get()).toEqual({ state: 'done' });
    ingest('new-update', invitationIcs({ ...plain, sequence: 2 }));
    expect(starts()).toEqual(['2026-01-06T10:00']);
  });
});
