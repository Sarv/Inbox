/**
 * The organizer moves or changes one meeting of a series (audit calendar-3).
 * What the calendar shows afterwards is either the new time or marked as
 * possibly old; never an old time that looks certain.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../electron/services/core-db', () => ({ getCoreDb: () => { throw new Error('Use an isolated calendar database.'); } }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ registryAccountEmail: vi.fn() }));
vi.mock('../../../../electron/shared', () => ({ findStorageForEmail: vi.fn(), getAccountIdForStorage: vi.fn(), getAllAccountRuntimes: vi.fn(() => []), getMainWindow: vi.fn(), getSyncEngineFor: vi.fn() }));

import { CalendarMailSync, type CalendarMailTarget } from '../../../../electron/services/calendar-mail-sync';
import { CalendarInvitationValidationError, LocalCalendarInvitationService } from '../../../../electron/services/local-calendar-invitations';
import { LocalCalendarService } from '../../../../electron/services/local-calendar-service';
import { googleInvitation, invitationIcs, outlookInvitation, type InvitationIcsOptions } from '../../../helpers/invitation-ics';

const NOW = Date.parse('2026-01-05T08:00Z');
const range = { startMs: Date.parse('2026-01-05T00:00Z'), endMs: Date.parse('2026-01-27T00:00Z') };
const FIRST = Date.parse('2026-01-06T10:00Z');
const SECOND = Date.parse('2026-01-13T10:00Z');
let db: Database.Database;
let calendar: LocalCalendarService;
let invitations: LocalCalendarInvitationService;
const open = () => { calendar = new LocalCalendarService(db, () => NOW); invitations = new LocalCalendarInvitationService(db, () => NOW); };
beforeEach(() => { db = new Database(':memory:'); open(); calendar.savePreferences({ ...calendar.getPreferences(), timeZone: 'UTC' }); });
afterEach(() => db.close());

const ingest = (emailId: string, text: string, extra: Record<string, unknown> = {}) => invitations.ingest({ accountId: 'a', accountEmail: 'me@example.com', fromAddress: 'organizer@example.com', emailId, ics: text, ...extra });
/** Tuesdays 10:00-11:00 UTC. */
const series = (options: InvitationIcsOptions = {}): InvitationIcsOptions => ({ times: ['DTSTART:20260106T100000Z', 'DTEND:20260106T110000Z'], ...options, extra: ['RRULE:FREQ=WEEKLY;BYDAY=TU', ...(options.extra ?? [])] });
/** One of them, on 13 January unless told otherwise, now 15:00-16:00. */
const moved = (options: InvitationIcsOptions & { of?: string } = {}): InvitationIcsOptions => ({ sequence: 1, times: ['DTSTART:20260113T150000Z', 'DTEND:20260113T160000Z'], ...options, extra: [`RECURRENCE-ID:${options.of ?? '20260113T100000Z'}`, ...(options.extra ?? [])] });
const shown = () => calendar.snapshot(range).occurrences.map(item => `${new Date(item.startMs).toISOString().slice(5, 16)} ${item.event.title} ${item.event.status}`);
const starts = () => calendar.snapshot(range).occurrences.map(item => new Date(item.startMs).toISOString().slice(5, 16));
const meeting = (startMs: number) => calendar.snapshot(range).occurrences.find(item => item.startMs === startMs)!;
const lookup = (emailId: string) => invitations.lookup({ accountId: 'a', emailId })!;
const answer = (emailId: string, response: 'accepted' | 'declined') => {
  const prepared = invitations.prepareResponse({ accountId: 'a', emailId, response });
  return invitations.commitResponse({ invitationId: prepared.invitationId, versionToken: prepared.versionToken, response });
};
const MOVED = ['01-06T10:00', '01-13T15:00', '01-20T10:00'];
const UNMOVED = ['01-06T10:00', '01-13T10:00', '01-20T10:00'];
/** Marked: the meetings shown with "the organizer changed this". */
const mark = () => [...invitations.eventSources().values()].find(source => source.unreadChange)?.unreadChange;

describe('one moved meeting of a series', () => {
  // Breaks: the user joins at the old time, because the calendar still shows it.
  it.each([
    ['Google', googleInvitation(), googleInvitation({ rule: '', sequence: 1, start: '20260113T163000', end: '20260113T170000', extra: ['RECURRENCE-ID;TZID=Asia/Kolkata:20260113T110000'] })],
    ['Outlook', outlookInvitation(), outlookInvitation({ rule: '', sequence: 1, start: '20260113T163000', end: '20260113T170000', extra: ['RECURRENCE-ID;TZID=India Standard Time:20260113T110000'] })],
  ])('moves that one only (%s)', (_name, first, change) => {
    ingest('series', first);
    expect(ingest('change', change)).toMatchObject({ status: 'updated', invitation: { cancelled: false, recurrence: true, startMs: Date.parse('2026-01-13T11:00Z'), occurrenceStartMs: Date.parse('2026-01-13T05:30Z') } });
    expect(starts()).toEqual(['01-06T05:30', '01-13T11:00', '01-20T05:30']);
    expect(mark()).toBeUndefined();
  });

  // Breaks: a restart, or the same email read twice, moves the meeting back or adds it again.
  it('stays moved after a restart and when the email is read again', () => {
    ingest('series', invitationIcs(series())); ingest('change', invitationIcs(moved({ summary: 'Moved' })));
    open();
    expect(ingest('change', invitationIcs(moved({ summary: 'Moved' }))).status).toBe('unchanged');
    expect(ingest('copy', invitationIcs(moved({ summary: 'Moved' }))).status).toBe('unchanged');
    expect(shown()).toEqual(['01-06T10:00 Team planning tentative', '01-13T15:00 Moved tentative', '01-20T10:00 Team planning tentative']);
  });

  // Breaks: a late or repeated older email puts the meeting back to a time the organizer has changed since.
  it('keeps the newest of several moves, whichever email comes first', () => {
    ingest('series', invitationIcs(series()));
    ingest('third', invitationIcs(moved({ sequence: 3 })));
    expect(ingest('second', invitationIcs(moved({ sequence: 2, times: ['DTSTART:20260114T090000Z', 'DTEND:20260114T100000Z'] }))).status).toBe('stale');
    expect(ingest('same-revision', invitationIcs(moved({ sequence: 3, summary: 'Conflicting' }))).status).toBe('stale');
    expect(starts()).toEqual(MOVED);
    expect(ingest('fourth', invitationIcs(moved({ sequence: 4, times: ['DTSTART:20260114T090000Z', 'DTEND:20260114T100000Z'] }))).status).toBe('updated');
    expect(starts()).toEqual(['01-06T10:00', '01-14T09:00', '01-20T10:00']);
  });

  // Breaks: the user is shown as having accepted a time they never saw, or an accepted meeting stops reminding once it is moved.
  it('asks again for the new time but keeps the reminder; a new title alone changes neither', () => {
    ingest('series', invitationIcs(series())); answer('series', 'accepted');
    ingest('title', invitationIcs(moved({ of: '20260120T100000Z', times: ['DTSTART:20260120T100000Z', 'DTEND:20260120T110000Z'], summary: 'Budget' })));
    ingest('change', invitationIcs(moved()));
    expect(shown()).toEqual(['01-06T10:00 Team planning confirmed', '01-13T15:00 Team planning tentative', '01-20T10:00 Budget confirmed']);
    expect(calendar.snapshot(range).occurrences.map(item => item.event.reminderMinutes)).toEqual([10, 10, 10]);
    // The user answers the series again: the moved one is in it, and a new title does not ask once more.
    answer('series', 'accepted');
    ingest('new-title', invitationIcs(series({ sequence: 2, summary: 'Renamed' })));
    expect(shown()).toEqual(['01-06T10:00 Renamed confirmed', '01-13T15:00 Team planning confirmed', '01-20T10:00 Budget confirmed']);
  });
  it('leaves a declined series declined', () => {
    ingest('series', invitationIcs(series())); answer('series', 'declined'); ingest('change', invitationIcs(moved()));
    expect(meeting(Date.parse('2026-01-13T15:00Z')).event).toMatchObject({ status: 'cancelled', busy: false });
  });

  // Breaks: "View in calendar" on the email opens nothing, and "Open email" on the meeting opens another email.
  it('links the email and the meeting to each other', () => {
    ingest('series', invitationIcs(series())); ingest('change', invitationIcs(moved()));
    const occurrence = meeting(Date.parse('2026-01-13T15:00Z')); const link = lookup('change');
    expect(link).toMatchObject({ eventId: occurrence.eventId, startMs: occurrence.startMs });
    expect(invitations.eventSources().get(occurrence.event.id)!.emailId).toBe('change');
    expect(invitations.eventSources().get(occurrence.eventId)!.emailId).toBe('series');
    // An answer to one meeting only cannot be written, so none is offered as if it could.
    expect(() => invitations.prepareResponse({ accountId: 'a', emailId: 'change', response: 'accepted' })).toThrow('cannot receive an RSVP');
  });

  // Breaks: "View in calendar" on the invitation opens nothing once the first meeting of the series was moved, cancelled or deleted.
  it('names the first meeting of the series that is on the calendar', () => {
    const first = (emailId = 'series') => lookup(emailId).firstShownMs && new Date(lookup(emailId).firstShownMs!).toISOString().slice(5, 16);
    const { event } = ingest('series', invitationIcs(series()));
    expect(lookup('series')).not.toHaveProperty('firstShownMs');
    ingest('change', invitationIcs(moved())); expect(first()).toBeUndefined();
    ingest('first-moved', invitationIcs(moved({ of: '20260106T100000Z', times: ['DTSTART:20260106T170000Z', 'DTEND:20260106T180000Z'] })));
    expect(first()).toBe('01-06T17:00');
    ingest('first-off', invitationIcs(moved({ of: '20260106T100000Z', method: 'CANCEL', sequence: 2, times: [] })));
    expect(first()).toBe('01-13T15:00');
    calendar.deleteEvent({ id: meeting(Date.parse('2026-01-13T15:00Z')).event.id, scope: 'occurrence' });
    expect(first()).toBe('01-20T10:00');
    // The email about one meeting still names that one.
    for (const single of ['change', 'first-off']) expect(lookup(single)).not.toHaveProperty('firstShownMs');
    expect(calendar.firstStart(calendar.getEvent(event!.id)!)).toBe(Date.parse('2026-01-20T10:00Z'));
  });
  // Breaks: an invitation dated at the end of the calendar fails while its first meeting is looked up, and is read again for ever.
  it('reads a series in the last year there is', () => {
    expect(ingest('series', invitationIcs({ ...series(), times: ['DTSTART:99991207T100000Z', 'DTEND:99991207T110000Z'], extra: ['RRULE:FREQ=WEEKLY;COUNT=3', 'EXDATE:99991207T100000Z'] })).status).toBe('added');
    expect(lookup('series')).not.toHaveProperty('firstShownMs');
  });
  it('names none when every meeting of the series is off', () => {
    ingest('series', invitationIcs({ ...series(), extra: ['RRULE:FREQ=WEEKLY;COUNT=1', 'EXDATE:20260106T100000Z'] }));
    expect(starts()).toEqual([]); expect(lookup('series')).not.toHaveProperty('firstShownMs');
  });

  // Breaks: a whole-day meeting moves to the wrong date for a user in another zone.
  it('moves a whole day by its date, whatever zone is on screen', () => {
    ingest('series', invitationIcs(series({ times: ['DTSTART;VALUE=DATE:20260106', 'DTEND;VALUE=DATE:20260107'] })));
    calendar.savePreferences({ ...calendar.getPreferences(), timeZone: 'America/Los_Angeles' });
    ingest('change', invitationIcs({ sequence: 1, times: ['DTSTART;VALUE=DATE:20260115', 'DTEND;VALUE=DATE:20260116'], extra: ['RECURRENCE-ID;VALUE=DATE:20260113'] }));
    ingest('again', invitationIcs({ sequence: 2, times: ['DTSTART;VALUE=DATE:20260116', 'DTEND;VALUE=DATE:20260117'], extra: ['RECURRENCE-ID;VALUE=DATE:20260113'] }));
    expect(calendar.snapshot(range).occurrences.map(item => item.event.startDate === '2026-01-16' || new Date(item.startMs).toISOString().slice(0, 10))).toEqual(['2026-01-06', true, '2026-01-20']);
  });

  // Breaks: another account's or another person's email moves a meeting it has nothing to do with.
  // Breaks: a cancellation from before the series was planned again takes a meeting off the calendar.
  it('ignores a cancellation older than the series', () => {
    ingest('series', invitationIcs(series({ sequence: 3 })));
    expect(ingest('old-cancel', invitationIcs(moved({ method: 'CANCEL', times: [] }))).status).toBe('stale');
    expect(starts()).toEqual(UNMOVED);
  });
  // Breaks: an account id that now belongs to another address answers for the old one.
  it('refuses a change once the account is somebody else\'s, with its own code for the log', () => {
    ingest('series', invitationIcs(series()));
    const refuse = (accountEmail: string) => { try { ingest('change', invitationIcs(moved({ attendee: accountEmail })), { accountEmail }); return 'read'; } catch (error) { return (error as CalendarInvitationValidationError).code; } };
    expect(refuse('new@example.com')).toBe('IDENTITY_CHANGED');
    expect(starts()).toEqual(UNMOVED); expect(refuse('me@example.com')).toBe('read');
  });
  // Breaks: a hostile organizer fills the database with thousands of changed meetings of one series.
  it('stops at two thousand changed meetings', () => {
    ingest('series', invitationIcs(series()));
    const { id } = db.prepare('SELECT id FROM local_calendar_invitations').get() as { id: string };
    const add = db.prepare("INSERT INTO local_calendar_invitation_cancellations(invitation_id,original_start,sequence,dtstamp_ms,fingerprint,user_deleted,superseded) VALUES (?,?,0,0,'x',0,1)");
    db.transaction(() => { for (let i = 0; i < 2000; i++) add.run(id, i); })();
    for (const text of [invitationIcs(moved()), invitationIcs(moved({ method: 'CANCEL', times: [] })), invitationIcs(series({ sequence: 1 }), [moved()])]) expect(() => ingest('one-more', text)).toThrow('too many changed occurrences');
    expect(starts()).toEqual(UNMOVED);
  });
  it('takes the change only from the same organizer, for the account it was sent to', () => {
    ingest('series', invitationIcs(series()));
    expect(() => ingest('stranger', invitationIcs(moved()), { fromAddress: 'other@example.com' })).toThrow('does not match');
    ingest('own-event', invitationIcs(moved({ organizer: 'other@example.com', summary: 'Theirs' })), { fromAddress: 'other@example.com' });
    ingest('other-account', invitationIcs(moved({ summary: 'Other account' })), { accountId: 'b' });
    expect(shown().filter(line => line.includes('Team planning')).map(line => line.slice(0, 11))).toEqual(UNMOVED);
    expect(mark()).toBeUndefined();
  });

  // Breaks: a failed write leaves half a change: the old time gone and the new one missing.
  it('changes nothing when saving fails', () => {
    ingest('series', invitationIcs(series()));
    db.exec("CREATE TRIGGER refuse BEFORE INSERT ON local_calendar_invitation_emails BEGIN SELECT RAISE(ABORT, 'disk'); END;");
    expect(() => ingest('change', invitationIcs(moved()))).toThrow('disk');
    expect(starts()).toEqual(UNMOVED);
    db.exec('DROP TRIGGER refuse');
    ingest('change', invitationIcs(moved()));
    expect(starts()).toEqual(MOVED);
  });
  it('stops at a change it can no longer read instead of dropping it', () => {
    ingest('series', invitationIcs(series())); ingest('change', invitationIcs(moved()));
    db.prepare("UPDATE local_calendar_invitation_cancellations SET moved='{'").run();
    expect(() => ingest('title', invitationIcs(series({ sequence: 2, summary: 'Renamed' })))).toThrow('could not be read');
    expect(starts()).toEqual(MOVED);
  });
});

describe('what the user decided about the moved meeting', () => {
  // Breaks: a meeting the user deleted comes back when its organizer moves it.
  it('does not bring back a meeting the user deleted, before or after it was moved', () => {
    const id = ingest('series', invitationIcs(series())).event!.id;
    calendar.deleteEvent({ id, scope: 'occurrence', occurrenceStartMs: SECOND });
    expect(ingest('change', invitationIcs(moved())).status).toBe('stale');
    expect(starts()).toEqual(['01-06T10:00', '01-20T10:00']);
    expect(lookup('change')).not.toHaveProperty('eventId');
    ingest('other', invitationIcs(moved({ of: '20260120T100000Z', times: ['DTSTART:20260121T100000Z', 'DTEND:20260121T110000Z'] })));
    calendar.deleteEvent({ id: meeting(Date.parse('2026-01-21T10:00Z')).event.id, scope: 'occurrence' });
    ingest('title', invitationIcs(series({ sequence: 2, summary: 'Renamed' })));
    ingest('moved-again', invitationIcs(moved({ sequence: 3 })));
    expect(starts()).toEqual(['01-06T10:00']);
    // Not even after the organizer cancelled it and put it back on.
    ingest('cancelled', invitationIcs(moved({ method: 'CANCEL', sequence: 4, times: [] })));
    ingest('back-on', invitationIcs(moved({ sequence: 5 })));
    expect(starts()).toEqual(['01-06T10:00']);
  });

  // Breaks: a reminder or note the user set for that one meeting is lost when it moves.
  it('keeps the reminder and notes set for that meeting', () => {
    const id = ingest('series', invitationIcs(series())).event!.id;
    const own = calendar.occurrenceOf(calendar.getEvent(id)!, SECOND)!;
    invitations.saveInvitedEvent({ ...own, id, scope: 'occurrence', occurrenceStartMs: SECOND, reminderMinutes: 60, privateNotes: 'Bring the plan' });
    ingest('change', invitationIcs(moved()));
    ingest('title', invitationIcs(series({ sequence: 2, summary: 'Renamed' })));
    expect(meeting(Date.parse('2026-01-13T15:00Z')).event).toMatchObject({ reminderMinutes: 60, privateNotes: 'Bring the plan' });
  });

  // Breaks: deleting a series does not last: the next moved meeting of it is back on the calendar.
  it('adds nothing of a series the user deleted, but a series sent again has the move in it', () => {
    const id = ingest('series', invitationIcs(series())).event!.id;
    calendar.deleteEvent({ id });
    expect(ingest('change', invitationIcs(moved())).status).toBe('stale');
    expect(starts()).toEqual([]);
    ingest('again', invitationIcs(series({ sequence: 1, stamp: '20260105T060000Z' })));
    expect(starts()).toEqual(MOVED);
  });
});

describe('a move and later updates of the series', () => {
  // Breaks: adding a guest or renaming the series silently puts a moved meeting back to its old time.
  it('keeps the move when the series only gets a new title, and drops it when the series gets new times', () => {
    ingest('series', invitationIcs(series())); ingest('change', invitationIcs(moved()));
    ingest('title', invitationIcs(series({ sequence: 2, summary: 'Renamed' })));
    expect(shown().map(line => line.slice(0, 19))).toEqual(['01-06T10:00 Renamed', '01-13T15:00 Team pl', '01-20T10:00 Renamed']);
    ingest('times', invitationIcs({ sequence: 3, times: ['DTSTART:20260106T120000Z', 'DTEND:20260106T130000Z'], extra: ['RRULE:FREQ=WEEKLY;BYDAY=TU'] }));
    expect(starts()).toEqual(['01-06T12:00', '01-13T12:00', '01-20T12:00']);
    // The email about the replaced move still says what it was, without a meeting behind it.
    expect(lookup('change')).toMatchObject({ startMs: Date.parse('2026-01-13T15:00Z'), cancelled: false });
    expect(lookup('change')).not.toHaveProperty('eventId');
    // And it stays replaced at the next new title.
    ingest('title-2', invitationIcs({ sequence: 4, summary: 'Again', times: ['DTSTART:20260106T120000Z', 'DTEND:20260106T130000Z'], extra: ['RRULE:FREQ=WEEKLY;BYDAY=TU'] }));
    expect(starts()).toEqual(['01-06T12:00', '01-13T12:00', '01-20T12:00']);
  });
  it('drops the move when the series now leaves that day out', () => {
    ingest('series', invitationIcs(series())); ingest('change', invitationIcs(moved()));
    ingest('without', invitationIcs(series({ sequence: 2, extra: ['EXDATE:20260113T100000Z'] })));
    expect(starts()).toEqual(['01-06T10:00', '01-20T10:00']);
  });

  // Breaks: a meeting the organizer left out of the series is on the calendar, or never returns when they put it back.
  it('leaves out the meetings the organizer leaves out, and only as long as they do', () => {
    ingest('series', invitationIcs(series({ extra: ['EXDATE:20260113T100000Z'] })));
    expect(starts()).toEqual(['01-06T10:00', '01-20T10:00']);
    ingest('change', invitationIcs(moved()));
    expect(starts()).toEqual(MOVED);
    ingest('gone-again', invitationIcs(series({ sequence: 2, extra: ['EXDATE:20260113T100000Z', 'EXDATE:20260106T100000Z'] })));
    expect(starts()).toEqual(['01-20T10:00']);
    ingest('all', invitationIcs(series({ sequence: 3 })));
    expect(starts()).toEqual(UNMOVED);
  });

  // Breaks: a moved meeting that was then cancelled still blocks the user's time, or one put back on stays missing.
  it('follows a move by a cancellation, and a cancellation by a move', () => {
    ingest('series', invitationIcs(series())); ingest('change', invitationIcs(moved()));
    ingest('cancel', invitationIcs(moved({ method: 'CANCEL', sequence: 2, times: [] })));
    expect(starts()).toEqual(['01-06T10:00', '01-20T10:00']);
    expect(lookup('change')).toMatchObject({ cancelled: true });
    ingest('back', invitationIcs(moved({ sequence: 3 })));
    expect(starts()).toEqual(MOVED);
  });
  it('cancels the moved meeting with its series', () => {
    ingest('series', invitationIcs(series())); ingest('change', invitationIcs(moved()));
    ingest('cancel', invitationIcs(series({ method: 'CANCEL', sequence: 2 })));
    expect(calendar.snapshot(range).occurrences.map(item => item.event.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(ingest('late', invitationIcs(moved({ sequence: 3 }))).status).toBe('stale');
  });
});

describe('a series sent together with its changed meetings', () => {
  const together = (options: InvitationIcsOptions = {}) => invitationIcs(series(options), [moved({ sequence: options.sequence ?? 0 }), { ...moved({ of: '20260120T100000Z', times: ['DTSTART:20260120T100000Z', 'DTEND:20260120T110000Z'] }), extra: ['RECURRENCE-ID:20260120T100000Z', 'STATUS:CANCELLED'] }]);
  // Breaks: an invitation from an app that sends the whole series at once is refused, so nothing of it is in the calendar.
  it('adds the series with one meeting moved and one cancelled', () => {
    expect(ingest('all', together()).status).toBe('added');
    expect(starts()).toEqual(['01-06T10:00', '01-13T15:00']);
    expect(lookup('all')).toMatchObject({ recurrence: true, startMs: FIRST, cancelled: false });
  });
  // Breaks: an update that no longer lists a moved meeting leaves it at the time the organizer took back.
  it('is the whole truth about the series: an older move it does not list is over', () => {
    ingest('series', invitationIcs(series())); ingest('change', invitationIcs(moved({ of: '20260106T100000Z', times: ['DTSTART:20260107T100000Z', 'DTEND:20260107T110000Z'] })));
    ingest('all', together({ sequence: 2 }));
    expect(starts()).toEqual(['01-06T10:00', '01-13T15:00']);
  });
  it('takes a newer change from it even when the series itself is not newer', () => {
    ingest('series', invitationIcs(series()));
    expect(ingest('all', invitationIcs(series(), [moved()])).status).toBe('updated');
    expect(starts()).toEqual(MOVED);
    expect(ingest('all-again', invitationIcs(series(), [moved()])).status).toBe('stale');
  });
  // Breaks: a deleted meeting comes back because the next update lists it.
  // Breaks: an update sent before the last move, but read after it, puts that meeting back to the earlier time.
  it('does not undo a newer move of the same meeting', () => {
    ingest('series', invitationIcs(series()));
    ingest('move', invitationIcs(moved({ sequence: 6 })));
    ingest('together', invitationIcs(series({ sequence: 2 }), [moved({ sequence: 1, times: ['DTSTART:20260113T080000Z', 'DTEND:20260113T090000Z'] })]));
    expect(starts()).toEqual(MOVED);
  });
  it('leaves a meeting the user deleted deleted', () => {
    const id = ingest('series', invitationIcs(series())).event!.id;
    calendar.deleteEvent({ id, scope: 'occurrence', occurrenceStartMs: SECOND });
    ingest('all', together({ sequence: 2 }));
    expect(starts()).toEqual(['01-06T10:00']);
  });
  // Breaks: an email with two meetings that have nothing in common, or one built to stall the app, changes the calendar.
  it.each([
    ['another meeting', [{ ...moved(), uid: 'other' }]],
    ['two series', [series({ uid: 'meeting-uid' })]],
    ['the same meeting twice', [moved(), moved({ sequence: 2 })]],
    ['an override that repeats', [moved({ extra: ['RRULE:FREQ=DAILY'] })]],
    ['hundreds of meetings', Array.from({ length: 200 }, (_, index) => moved({ of: `2026${String(index % 12 + 1).padStart(2, '0')}13T100000Z` }))],
  ])('refuses %s', (_name, more) => {
    expect(() => ingest('bad', invitationIcs(series(), more as InvitationIcsOptions[]))).toThrow(CalendarInvitationValidationError);
    expect(starts()).toEqual([]);
  });
});

describe('one meeting of a series we were not sent', () => {
  // Breaks: a person invited to a single meeting of somebody's series does not see it at all.
  it('is a meeting of its own, with the user\'s own fields only to change', () => {
    const { status, event } = ingest('only', invitationIcs(moved()), { organizerKnown: true });
    expect(status).toBe('added'); expect(starts()).toEqual(['01-13T15:00']);
    expect(event).toMatchObject({ status: 'tentative', reminderMinutes: 10 });
    const saved = invitations.saveInvitedEvent({ ...event!, title: 'Changed here', reminderMinutes: 30 });
    expect(saved).toMatchObject({ title: 'Team planning', reminderMinutes: 30 });
    ingest('moved-again', invitationIcs(moved({ sequence: 2, times: ['DTSTART:20260114T150000Z', 'DTEND:20260114T160000Z'] })));
    expect(starts()).toEqual(['01-14T15:00']);
    expect(meeting(Date.parse('2026-01-14T15:00Z')).event.reminderMinutes).toBe(30);
    expect(invitations.eventSources().get(event!.id)!.emailId).toBe('moved-again');
  });
  // Breaks: old mail is read newest first, so the meeting is in the calendar twice, or back at its old time.
  it('joins its series when that arrives later', () => {
    const { event } = ingest('change', invitationIcs(moved()));
    invitations.saveInvitedEvent({ ...event!, privateNotes: 'Mine' });
    ingest('series', invitationIcs(series()));
    expect(starts()).toEqual(MOVED);
    expect(meeting(Date.parse('2026-01-13T15:00Z')).event).toMatchObject({ id: event!.id, parentEventId: expect.any(String), privateNotes: 'Mine' });
  });
  it('stays deleted when its series arrives', () => {
    const { event } = ingest('change', invitationIcs(moved()));
    calendar.deleteEvent({ id: event!.id });
    expect(ingest('again', invitationIcs(moved({ sequence: 2 }))).status).toBe('stale');
    ingest('series', invitationIcs(series()));
    expect(starts()).toEqual(['01-06T10:00', '01-20T10:00']);
  });
  it('is shown as cancelled, alone or with its series, and is not doubled by a late series', () => {
    const { event } = ingest('change', invitationIcs(moved()));
    ingest('cancel', invitationIcs(moved({ method: 'CANCEL', sequence: 2, times: [] })));
    expect(calendar.getEvent(event!.id)).toMatchObject({ status: 'cancelled', busy: false });
    ingest('series', invitationIcs(series()));
    expect(starts()).toEqual(['01-06T10:00', '01-20T10:00']);
    ingest('single', invitationIcs(moved({ uid: 'second' })));
    ingest('cancel-all', invitationIcs({ ...series({ uid: 'second', method: 'CANCEL', sequence: 2 }) }));
    expect(meeting(Date.parse('2026-01-13T15:00Z')).event.status).toBe('cancelled');
  });
  it('waits for a calendar to put it in', () => {
    calendar.deleteCalendar(calendar.getCalendars()[0]!.id);
    expect(() => ingest('only', invitationIcs(moved()))).toThrow('Create a local calendar');
    calendar.saveCalendar({ name: 'New', color: '#16a34a', visible: true, blocksAvailability: true, isDefault: true });
    expect(ingest('only', invitationIcs(moved())).status).toBe('added');
  });
});

describe('a change the app cannot apply', () => {
  const refused = (emailId: string, text: string) => { try { ingest(emailId, text); return undefined; } catch (error) { return error as CalendarInvitationValidationError; } };
  // Breaks: "this and following" moved, and the calendar shows the old times as if they were certain.
  it('marks the series until a newer update of it arrives', () => {
    const id = ingest('series', invitationIcs(series())).event!.id;
    expect(refused('later-ones', invitationIcs(moved({ extra: ['RECURRENCE-ID;RANGE=THISANDFUTURE:20260113T100000Z'].slice(1), of: '20260113T100000Z' })))).toBeUndefined();
    const text = invitationIcs({ sequence: 2, times: ['DTSTART:20260113T150000Z', 'DTEND:20260113T160000Z'], extra: ['RECURRENCE-ID;RANGE=THISANDFUTURE:20260113T100000Z'] });
    expect(refused('range', text)).toMatchObject({ marked: true });
    expect(invitations.eventSources().get(id)!.unreadChange).toEqual({ emailId: 'range', single: false });
    // Read again, it has nothing new to say.
    expect(refused('range', text)).toMatchObject({ marked: false });
    open();
    expect(mark()).toEqual({ emailId: 'range', single: false });
    ingest('new-times', invitationIcs(series({ sequence: 3 })));
    expect(mark()).toBeUndefined();
  });
  it('marks only the meeting it is about when that is known', () => {
    ingest('series', invitationIcs(series()));
    expect(refused('odd', invitationIcs(moved({ extra: ['TRANSP:SOMETIMES'] })))).toMatchObject({ marked: true });
    expect(mark()).toEqual({ emailId: 'odd', single: true, startMs: SECOND });
    expect(starts()).toEqual(UNMOVED);
    // A new title for the series does not settle it; a readable change to that meeting does.
    ingest('title', invitationIcs(series({ sequence: 2, summary: 'Renamed' })));
    expect(mark()).toBeDefined();
    ingest('readable', invitationIcs(moved({ sequence: 3 })));
    expect(mark()).toBeUndefined();
  });
  // Breaks: a rule we cannot read replaces a weekly meeting, and nothing on the calendar says so.
  it('marks a series whose new rule cannot be shown', () => {
    ingest('series', invitationIcs(series()));
    refused('yearly', invitationIcs({ sequence: 1, times: ['DTSTART:20260106T100000Z', 'DTEND:20260106T110000Z'], extra: ['RRULE:FREQ=YEARLY'] }));
    expect(mark()).toEqual({ emailId: 'yearly', single: false });
    ingest('cancel', invitationIcs(series({ method: 'CANCEL', sequence: 2 })));
    expect(mark()).toBeUndefined();
  });
  // Breaks: old mail, read newest first: an earlier move is dropped without a word although nobody took it back.
  it('marks a meeting an older email had moved', () => {
    ingest('series', invitationIcs(series({ sequence: 2 })));
    expect(ingest('older-move', invitationIcs(moved())).status).toBe('updated');
    expect(mark()).toEqual({ emailId: 'older-move', single: true, startMs: SECOND });
    expect(starts()).toEqual(UNMOVED);
    // Same time, other title: nothing to be wrong about.
    ingest('new-times', invitationIcs(series({ sequence: 3, times: ['DTSTART:20260106T110000Z', 'DTEND:20260106T120000Z'] })));
    expect(mark()).toBeUndefined();
    ingest('older-title', invitationIcs(moved({ of: '20260113T110000Z', times: ['DTSTART:20260113T110000Z', 'DTEND:20260113T120000Z'] })));
    expect(mark()).toBeUndefined();
  });
  // Breaks: a move that arrives before the new times of its series is thrown away.
  it('keeps a move to a version of the series that is still on its way', () => {
    ingest('series', invitationIcs(series()));
    ingest('early', invitationIcs(moved({ sequence: 2, of: '20260114T100000Z', times: ['DTSTART:20260114T150000Z', 'DTEND:20260114T160000Z'] })));
    expect(starts()).toEqual(UNMOVED); expect(mark()).toEqual({ emailId: 'early', single: true });
    ingest('wednesdays', invitationIcs({ sequence: 1, times: ['DTSTART:20260107T100000Z', 'DTEND:20260107T110000Z'], extra: ['RRULE:FREQ=WEEKLY;BYDAY=WE'] }));
    expect(starts()).toEqual(['01-07T10:00', '01-14T15:00', '01-21T10:00']);
    expect(mark()).toBeUndefined();
  });
  // Breaks: an update in between, which does not have that meeting either, throws the move away or calls it settled.
  it('keeps waiting while other updates pass', () => {
    ingest('series', invitationIcs(series()));
    ingest('early', invitationIcs(moved({ sequence: 5, of: '20260114T100000Z', times: ['DTSTART:20260114T150000Z', 'DTEND:20260114T160000Z'] })));
    ingest('title', invitationIcs(series({ sequence: 1, summary: 'Renamed' })));
    expect(starts()).toEqual(UNMOVED); expect(mark()).toEqual({ emailId: 'early', single: true });
    ingest('wednesdays', invitationIcs({ sequence: 2, times: ['DTSTART:20260107T100000Z', 'DTEND:20260107T110000Z'], extra: ['RRULE:FREQ=WEEKLY;BYDAY=WE'] }));
    expect(starts()).toEqual(['01-07T10:00', '01-14T15:00', '01-21T10:00']); expect(mark()).toBeUndefined();
  });
  // Breaks: opening that email a second time takes the warning away while the calendar still shows the old time.
  it('keeps waiting when the same email is read again', () => {
    ingest('series', invitationIcs(series()));
    const early = invitationIcs(moved({ sequence: 5, of: '20260114T100000Z', times: ['DTSTART:20260114T150000Z', 'DTEND:20260114T160000Z'] }));
    ingest('early', early); expect(ingest('early', early).status).toBe('unchanged');
    expect(starts()).toEqual(UNMOVED); expect(mark()).toEqual({ emailId: 'early', single: true });
  });
  // Breaks: the warning stays for good after the very email it was about could be read by a newer version of the app.
  it.each([
    ['one known meeting', { extra: ['RECURRENCE-ID:20260113T100000Z', 'TRANSP:SOMETIMES'] }],
    ['the whole series', { extra: ['RECURRENCE-ID;RANGE=THISANDFUTURE:20260113T100000Z'] }],
  ])('takes a mark on %s away when that email is read after all', (_what, options) => {
    ingest('series', invitationIcs(series()));
    expect(refused('odd', invitationIcs({ sequence: 1, times: ['DTSTART:20260113T150000Z', 'DTEND:20260113T160000Z'], ...options }))).toMatchObject({ marked: true });
    ingest('odd', invitationIcs(moved()), { reread: true });
    expect(starts()).toEqual(MOVED); expect(mark()).toBeUndefined();
  });
  it('marks the series when a cancellation names a meeting it does not have', () => {
    ingest('series', invitationIcs(series()));
    expect(refused('cancel', invitationIcs(moved({ method: 'CANCEL', sequence: 2, of: '20260114T100000Z', times: [] })))).toMatchObject({ marked: true });
    expect(mark()).toEqual({ emailId: 'cancel', single: true });
  });
  // Breaks: anybody can put a warning on somebody else's meeting, or a cancelled, deleted or already newer one gets it.
  it('marks nothing it has no reason to doubt', () => {
    const range2 = (options: InvitationIcsOptions) => invitationIcs({ times: ['DTSTART:20260113T150000Z', 'DTEND:20260113T160000Z'], extra: ['RECURRENCE-ID;RANGE=THISANDFUTURE:20260113T100000Z'], ...options });
    expect(refused('unknown', range2({ sequence: 1 }))).toMatchObject({ marked: false });
    const id = ingest('series', invitationIcs(series({ sequence: 5 }))).event!.id;
    expect(refused('older', range2({ sequence: 4 }))).toMatchObject({ marked: false });
    expect(refused('not-for-me', range2({ sequence: 6, attendee: 'else@example.com' }))).toMatchObject({ marked: false });
    expect(() => ingest('forged', range2({ sequence: 6 }), { fromAddress: 'other@example.com' })).toThrow('does not match');
    refused('newest', range2({ sequence: 8 })); refused('between', range2({ sequence: 7 }));
    expect(mark()).toMatchObject({ emailId: 'newest' });
    calendar.deleteEvent({ id });
    expect(refused('deleted', range2({ sequence: 9 }))).toMatchObject({ marked: false });
  });
});

describe('reading the refused changes again', () => {
  const target = (ics: string) => async (_account: string, id: string) => ({ accountEmail: 'me@example.com', folder: { path: 'INBOX' }, fetchIcs: async () => null, storeIcs: async () => {},
    email: { id, folderId: 'inbox', fromAddress: 'organizer@example.com', calendarIcs: ics, tags: '', uid: 1 } as CalendarMailTarget['email'] });
  // Breaks: a meeting moved before the update of the app stays at its old time for good.
  it('moves the meeting of an email the previous version refused', async () => {
    const changed = vi.fn();
    const sync = () => new CalendarMailSync({ database: () => db, changed, clock: () => NOW, ingest: input => invitations.ingest(input), resolve: target(invitationIcs(moved())) });
    ingest('series', invitationIcs(series()));
    sync().enqueue('a', 'change');
    db.prepare("UPDATE local_calendar_mail_work SET state='ignored',reader_version=4").run();
    await sync().drain();
    expect(starts()).toEqual(MOVED); expect(changed).toHaveBeenCalledOnce();
  });
  // Breaks: the mark is saved, but the open calendar goes on showing the old time without it.
  it('tells the window when a refused email marked a meeting, and only then', async () => {
    const changed = vi.fn();
    const sync = new CalendarMailSync({ database: () => db, changed, clock: () => NOW, ingest: input => invitations.ingest(input), resolve: target(invitationIcs(moved({ extra: ['TRANSP:SOMETIMES'] }))) });
    sync.enqueue('a', 'early'); await sync.drain();
    expect(changed).not.toHaveBeenCalled();
    ingest('series', invitationIcs(series()));
    sync.enqueue('a', 'odd'); await sync.drain();
    expect(changed).toHaveBeenCalledOnce();
    expect(db.prepare("SELECT state FROM local_calendar_mail_work WHERE email_id='odd'").get()).toEqual({ state: 'ignored' });
  });
});
