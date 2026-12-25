/**
 * What survives an organizer's update, and which meetings remind the user by
 * themselves (audit calendar-1). Real calendar and invitation services on an
 * in-memory database; nothing is mocked but the core DB's location.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../electron/services/core-db', () => ({ getCoreDb: () => { throw new Error('Use an isolated invitation database.'); } }));

import { LocalCalendarInvitationService } from '../../../../electron/services/local-calendar-invitations';
import { LocalCalendarService } from '../../../../electron/services/local-calendar-service';
import type { LocalCalendarEventInput } from '../../../../src/types/local-calendar';
import { invitationIcs as ics } from '../../../helpers/invitation-ics';

const NOW = Date.parse('2026-01-05T08:00Z');
const at = (text: string) => Date.parse(`${text}Z`);
const range = { startMs: at('2026-01-05T00:00'), endMs: at('2026-01-12T00:00') };
const DAILY = ['RRULE:FREQ=DAILY;COUNT=5'];
let db: Database.Database;
let calendar: LocalCalendarService;
let invitations: LocalCalendarInvitationService;
let clock = NOW;

const ingest = (emailId: string, text: string, overrides = {}) => invitations.ingest({ accountId: 'account-1', accountEmail: 'me@example.com', fromAddress: 'organizer@example.com', emailId, ics: text, ...overrides });
const respond = (emailId: string, response: 'accepted' | 'tentative' | 'declined') => invitations.commitResponse(invitations.prepareResponse({ accountId: 'account-1', emailId, response }));
const shown = () => calendar.snapshot(range).occurrences;
const starts = () => shown().map(item => new Date(item.startMs).toISOString().slice(0, 16));
const seriesEvent = () => [...calendar.getEvents().values()].find(event => !event.parentEventId)!;
/** The event as the editor sends it back, with the user's changes. */
const edit = (changes: Partial<LocalCalendarEventInput>, occurrence?: string): LocalCalendarEventInput => ({ ...seriesEvent(), scope: occurrence ? 'occurrence' : 'series', ...(occurrence ? { occurrenceStartMs: at(occurrence), startMs: at(occurrence), endMs: at(occurrence) + 3_600_000, recurrence: undefined } : {}), ...changes });

beforeEach(() => {
  clock = NOW; db = new Database(':memory:'); calendar = new LocalCalendarService(db, () => clock); invitations = new LocalCalendarInvitationService(db, () => clock);
  calendar.savePreferences({ ...calendar.getPreferences(), timeZone: 'UTC' });
});
afterEach(() => db.close());

describe('the reminder a meeting gets by itself', () => {
  // Breaks: the user accepts a meeting and nothing tells them when it starts.
  it('gives an accepted meeting the default reminder', () => {
    ingest('invite', ics());
    expect(seriesEvent().reminderMinutes).toBeNull();
    respond('invite', 'accepted');
    expect(seriesEvent()).toMatchObject({ reminderMinutes: 10, status: 'confirmed' });
    expect(calendar.dueReminders(at('2026-01-05T09:50'))).toHaveLength(1);
  });

  // Breaks: a colleague's meeting stays silent until it is answered, or a
  // stranger's invitation puts a notice on the screen by itself.
  it('reminds at once for a known organizer and never for a stranger', () => {
    ingest('colleague', ics(), { organizerKnown: true });
    ingest('stranger', ics({ uid: 'spam' }), { organizerKnown: false });
    expect(shown().map(item => item.event.reminderMinutes).sort()).toEqual([10, null].sort());
    expect(calendar.dueReminders(at('2026-01-05T09:50'))).toHaveLength(1);
  });

  // Breaks: "None" or "30 minutes" in the preferences changes nothing.
  it.each([[null, null], [30, 30]])('follows the preference %s', (minutes, expected) => {
    calendar.savePreferences({ ...calendar.getPreferences(), defaultReminderMinutes: minutes });
    ingest('invite', ics(), { organizerKnown: true });
    expect(seriesEvent().reminderMinutes).toBe(expected);
    respond('invite', 'accepted');
    expect(seriesEvent().reminderMinutes).toBe(expected);
  });

  // Breaks: a holiday announced by a colleague notifies at 23:50 the day before.
  it('gives a whole-day event no reminder', () => {
    ingest('day', ics({ times: ['DTSTART;VALUE=DATE:20260106', 'DTEND;VALUE=DATE:20260107'] }), { organizerKnown: true });
    respond('day', 'accepted');
    expect(seriesEvent().reminderMinutes).toBeNull();
  });

  // Breaks: a declined or a tentative answer to a stranger starts reminders.
  it.each(['tentative', 'declined'] as const)('adds none for a stranger after a %s answer', response => {
    ingest('invite', ics()); respond('invite', response);
    expect(seriesEvent().reminderMinutes).toBeNull();
  });

  // Breaks: the user switches a reminder off and it comes back with their next answer or the next update.
  it('stays off once the user chose None', () => {
    ingest('invite', ics(), { organizerKnown: true });
    invitations.saveInvitedEvent(edit({ reminderMinutes: null }));
    respond('invite', 'accepted');
    ingest('update', ics({ sequence: 1, times: ['DTSTART:20260105T120000Z', 'DTEND:20260105T130000Z'] }), { organizerKnown: true });
    expect(seriesEvent()).toMatchObject({ reminderMinutes: null, startMs: at('2026-01-05T12:00') });
  });

  // Breaks: every accepted meeting saved by an older version stays silent for ever.
  it('adds it once to meetings accepted before, leaving past, declined and unreadable ones alone', () => {
    const preferences = calendar.getPreferences();
    calendar.savePreferences({ ...preferences, defaultReminderMinutes: null });
    ingest('future', ics()); respond('future', 'accepted');
    ingest('past', ics({ uid: 'past', times: ['DTSTART:20260104T100000Z', 'DTEND:20260104T110000Z'] })); respond('past', 'accepted');
    ingest('weekly', ics({ uid: 'weekly', times: ['DTSTART:20251201T100000Z', 'DTEND:20251201T110000Z'], extra: ['RRULE:FREQ=WEEKLY'] })); respond('weekly', 'accepted');
    ingest('open', ics({ uid: 'open' }));
    ingest('damaged', ics({ uid: 'damaged' })); respond('damaged', 'accepted');
    // As an older version left them: accepted, and no word about reminders.
    db.exec("UPDATE local_calendar_invitations SET data = json_remove(data, '$.reminderSettled')");
    db.exec("UPDATE local_calendar_invitations SET data = '{' WHERE uid = 'damaged'");
    calendar.savePreferences(preferences);

    const reminderOf = (emailId: string) => calendar.getEvent(invitations.lookup({ accountId: 'account-1', emailId })!.eventId!)!.reminderMinutes;
    expect(invitations.settleAcceptedReminders()).toBe(2);
    expect([reminderOf('future'), reminderOf('weekly'), reminderOf('past'), reminderOf('open')]).toEqual([10, 10, null, null]);
    // Run again after the user switched one off: it stays off.
    calendar.updateSeries(invitations.lookup({ accountId: 'account-1', emailId: 'future' })!.eventId!, () => ({ reminderMinutes: null }));
    expect(invitations.settleAcceptedReminders()).toBe(0);
    expect(reminderOf('future')).toBeNull();
  });

  const reminderFor = (emailId: string) => calendar.getEvent(invitations.lookup({ accountId: 'account-1', emailId })!.eventId!)!.reminderMinutes;
  const organizer = { accountId: 'account-1', organizer: 'organizer@example.com' };
  // Breaks: an invitation read before the user's own sent mail, as on every first sync, stays "No reminder" for ever (LT-123).
  it('gives an invitation its reminder once the organizer turns out to be known, once', () => {
    ingest('open', ics()); ingest('maybe', ics({ uid: 'maybe' })); respond('maybe', 'tentative');
    ingest('weekly', ics({ uid: 'weekly', times: ['DTSTART:20251201T100000Z', 'DTEND:20251201T110000Z'], extra: ['RRULE:FREQ=WEEKLY'] }));
    expect(invitations.unknownOrganizers()).toEqual([organizer]);
    // The same person is a stranger to another account.
    expect(invitations.settleKnownOrganizers([{ ...organizer, accountId: 'account-2' }, { ...organizer, organizer: 'other@example.com' }])).toBe(0);
    expect(reminderFor('open')).toBeNull();
    expect(invitations.settleKnownOrganizers([organizer])).toBe(3);
    expect(['open', 'maybe', 'weekly'].map(reminderFor)).toEqual([10, 10, 10]);
    expect(invitations.unknownOrganizers()).toEqual([]);
    // Switched off since: it stays off.
    calendar.updateSeries(invitations.lookup({ accountId: 'account-1', emailId: 'open' })!.eventId!, () => ({ reminderMinutes: null }));
    expect(invitations.settleKnownOrganizers([organizer])).toBe(0);
    expect(reminderFor('open')).toBeNull();
  });
  // Breaks: a reminder the user removed comes back, or one starts for a meeting that is declined, cancelled or over.
  it('leaves alone what the user decided and what is not going to happen', () => {
    ingest('chosen', ics()); invitations.saveInvitedEvent(edit({ reminderMinutes: null }));
    ingest('declined', ics({ uid: 'declined' })); respond('declined', 'declined');
    ingest('cancelled', ics({ uid: 'cancelled' })); ingest('gone', ics({ uid: 'cancelled', method: 'CANCEL', sequence: 1 }));
    ingest('past', ics({ uid: 'past', times: ['DTSTART:20260104T100000Z', 'DTEND:20260104T110000Z'] }));
    ingest('damaged', ics({ uid: 'damaged' })); db.exec("UPDATE local_calendar_invitations SET data = '{' WHERE uid = 'damaged'");
    expect(invitations.settleKnownOrganizers([organizer])).toBe(0);
    expect(['chosen', 'declined', 'cancelled', 'past'].map(reminderFor)).toEqual([null, null, null, null]);
  });

  // Breaks: a run cut short leaves some meetings marked as done but silent.
  it('changes nothing when adding them fails half way', () => {
    ingest('future', ics()); respond('future', 'accepted');
    db.exec("UPDATE local_calendar_invitations SET data = json_remove(data, '$.reminderSettled')");
    calendar.updateSeries(seriesEvent().id, () => ({ reminderMinutes: null }));
    db.exec("CREATE TRIGGER fail_reminder BEFORE UPDATE ON local_calendar_events BEGIN SELECT RAISE(ABORT, 'fixture'); END;");
    expect(() => invitations.settleAcceptedReminders()).toThrow('fixture');
    db.exec('DROP TRIGGER fail_reminder');
    expect(invitations.settleAcceptedReminders()).toBe(1);
    expect(seriesEvent().reminderMinutes).toBe(10);
  });
});

describe('an organizer update keeps what the user decided', () => {
  // Breaks: a changed agenda silently removes the reminder, notes, calendar and "free" the user set.
  it('keeps the reminder, notes, calendar and busy choice of a single meeting', () => {
    ingest('invite', ics());
    const work = calendar.saveCalendar({ name: 'Work', color: '#16a34a', visible: true, blocksAvailability: true, isDefault: false });
    invitations.saveInvitedEvent(edit({ reminderMinutes: 30, privateNotes: 'Bring the figures', busy: false, calendarId: work.id }));
    ingest('update', ics({ sequence: 1, summary: 'Team planning, new room', times: ['DTSTART:20260105T120000Z', 'DTEND:20260105T130000Z'] }));
    expect(seriesEvent()).toMatchObject({ title: 'Team planning, new room', startMs: at('2026-01-05T12:00'), reminderMinutes: 30, privateNotes: 'Bring the figures', busy: false, calendarId: work.id });
  });

  // Breaks: a meeting of a series the user deleted is back after the organizer edits the agenda.
  it('keeps a single meeting the user deleted, also when the whole series moves to another hour', () => {
    ingest('series', ics({ extra: DAILY }));
    calendar.deleteEvent({ id: seriesEvent().id, scope: 'occurrence', occurrenceStartMs: at('2026-01-07T10:00') });
    ingest('agenda', ics({ sequence: 1, summary: 'New agenda', extra: DAILY }));
    expect(starts()).toEqual(['2026-01-05T10:00', '2026-01-06T10:00', '2026-01-08T10:00', '2026-01-09T10:00']);
    ingest('later', ics({ sequence: 2, times: ['DTSTART:20260105T140000Z', 'DTEND:20260105T150000Z'], extra: DAILY }));
    expect(starts()).toEqual(['2026-01-05T14:00', '2026-01-06T14:00', '2026-01-08T14:00', '2026-01-09T14:00']);
  });

  // Breaks: a reminder or note on one meeting of a series is lost, or that
  // meeting keeps showing the old title and time.
  it('keeps the reminder and notes set on one meeting, with the organizer\'s new title and time', () => {
    ingest('series', ics({ extra: DAILY }), { organizerKnown: true });
    invitations.saveInvitedEvent(edit({ reminderMinutes: 60, privateNotes: 'My turn to present' }, '2026-01-06T10:00'));
    ingest('later', ics({ sequence: 1, summary: 'Stand-up', times: ['DTSTART:20260105T140000Z', 'DTEND:20260105T143000Z'], extra: DAILY }));
    const second = shown()[1]!;
    expect(second.event).toMatchObject({ title: 'Stand-up', reminderMinutes: 60, privateNotes: 'My turn to present', startMs: at('2026-01-06T14:00'), endMs: at('2026-01-06T14:30') });
    expect(shown().map(item => item.event.reminderMinutes)).toEqual([10, 60, 10, 10, 10]);
    expect(shown()).toHaveLength(5);
  });

  // Breaks: a meeting that only follows its series is frozen as an exception for ever.
  it('lets a meeting without its own settings follow the series again', () => {
    ingest('series', ics({ extra: DAILY }));
    invitations.saveInvitedEvent(edit({}, '2026-01-06T10:00'));
    expect(calendar.getEvents().size).toBe(2);
    ingest('agenda', ics({ sequence: 1, summary: 'New agenda', extra: DAILY }));
    expect(calendar.getEvents().size).toBe(1);
    expect(shown()).toHaveLength(5);
  });

  // Breaks: a reminder kept for a day the series no longer has would point at nothing, or fail the update.
  it('drops a kept meeting whose day left the series', () => {
    ingest('series', ics({ extra: DAILY }));
    invitations.saveInvitedEvent(edit({ reminderMinutes: 60 }, '2026-01-09T10:00'));
    calendar.deleteEvent({ id: seriesEvent().id, scope: 'occurrence', occurrenceStartMs: at('2026-01-08T10:00') });
    ingest('shorter', ics({ sequence: 1, extra: ['RRULE:FREQ=DAILY;COUNT=2'] }));
    expect(starts()).toEqual(['2026-01-05T10:00', '2026-01-06T10:00']);
    expect(seriesEvent().excludedStarts).toBeUndefined();
  });

  // Breaks: a whole-day meeting of a series loses its note when the organizer retitles the series.
  it('keeps a note on one whole-day meeting', () => {
    const times = ['DTSTART;VALUE=DATE:20260105', 'DTEND;VALUE=DATE:20260106'];
    ingest('days', ics({ times, extra: DAILY }));
    invitations.saveInvitedEvent({ ...edit({ privateNotes: 'Half day' }, '2026-01-06T00:00'), startDate: '2026-01-06', endDate: '2026-01-07' });
    ingest('update', ics({ sequence: 1, times, summary: 'Workshop', extra: DAILY }));
    expect(shown()[1]!.event).toMatchObject({ title: 'Workshop', privateNotes: 'Half day', startDate: '2026-01-06', endDate: '2026-01-07' });
  });

  // Breaks: a meeting the organizer cancelled and planned again stays missing, because it looks like the user's own deletion.
  it('brings back a meeting the organizer cancelled and planned again', () => {
    ingest('series', ics({ extra: DAILY }));
    ingest('cancel-one', ics({ method: 'CANCEL', sequence: 1, times: [], extra: ['RECURRENCE-ID:20260106T100000Z'] }));
    expect(starts()).not.toContain('2026-01-06T10:00');
    ingest('again', ics({ sequence: 2, extra: DAILY }));
    expect(starts()).toContain('2026-01-06T10:00');
  });

  // Breaks: a meeting the user deleted comes back because the organizer cancelled it too and then changed the series.
  it('keeps a meeting deleted by the user and then cancelled by the organizer away', () => {
    ingest('series', ics({ extra: DAILY }));
    calendar.deleteEvent({ id: seriesEvent().id, scope: 'occurrence', occurrenceStartMs: at('2026-01-06T10:00') });
    ingest('cancel-one', ics({ method: 'CANCEL', sequence: 1, times: [], extra: ['RECURRENCE-ID:20260106T100000Z'] }));
    ingest('cancel-one-again', ics({ method: 'CANCEL', sequence: 2, times: [], extra: ['RECURRENCE-ID:20260106T100000Z'] }));
    ingest('agenda', ics({ sequence: 3, extra: DAILY }));
    expect(starts()).not.toContain('2026-01-06T10:00');
  });

  // Breaks: after "Decline" one meeting of the series still blocks time and reminds.
  it('applies an answer and a cancellation to the meetings kept apart as well', () => {
    ingest('series', ics({ extra: DAILY }), { organizerKnown: true });
    invitations.saveInvitedEvent(edit({ reminderMinutes: 60 }, '2026-01-06T10:00'));
    invitations.saveInvitedEvent(edit({ busy: false }, '2026-01-07T10:00'));
    respond('series', 'accepted');
    expect(shown().map(item => [item.event.status, item.event.busy])).toEqual([['confirmed', true], ['confirmed', true], ['confirmed', false], ['confirmed', true], ['confirmed', true]]);
    respond('series', 'declined');
    expect(shown().every(item => item.event.status === 'cancelled' && !item.event.busy)).toBe(true);
    respond('series', 'accepted');
    expect(shown().every(item => item.event.status === 'confirmed' && item.event.busy)).toBe(true);
    ingest('cancel', ics({ method: 'CANCEL', sequence: 1, times: [] }));
    expect(shown().every(item => item.event.status === 'cancelled' && !item.event.busy)).toBe(true);
    expect(calendar.dueReminders(at('2026-01-06T09:30'))).toEqual([]);
  });

  // Breaks: two accounts invited to the same meeting share one user's reminder or deletion.
  it('keeps each account\'s own copy apart', () => {
    ingest('mine', ics({ extra: DAILY }));
    ingest('theirs', ics({ extra: DAILY }), { accountId: 'account-2' });
    const [mine, theirs] = ['account-1', 'account-2'].map((accountId, index) => invitations.lookup({ accountId, emailId: index ? 'theirs' : 'mine' })!.eventId!);
    invitations.saveInvitedEvent({ ...calendar.getEvent(mine!)!, scope: 'series', reminderMinutes: 45 });
    expect(calendar.getEvent(theirs!)!.reminderMinutes).toBeNull();
    ingest('theirs-2', ics({ sequence: 1, extra: DAILY }), { accountId: 'account-2' });
    expect(calendar.getEvent(mine!)!.reminderMinutes).toBe(45);
  });

  // Breaks: a failed write loses the reminders it was about to keep.
  it('changes nothing when saving the update fails', () => {
    ingest('series', ics({ extra: DAILY }));
    invitations.saveInvitedEvent(edit({ reminderMinutes: 60 }, '2026-01-06T10:00'));
    const before = shown();
    db.exec("CREATE TRIGGER fail_single BEFORE INSERT ON local_calendar_events WHEN NEW.parent_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'fixture'); END;");
    expect(() => ingest('agenda', ics({ sequence: 1, summary: 'New', extra: DAILY }))).toThrow('fixture');
    expect(shown()).toEqual(before);
  });
});

describe('editing a meeting somebody else organizes', () => {
  // Breaks: a changed time or title is saved here only, so the user's calendar disagrees with the organizer's.
  it('saves only the user\'s own fields, whatever the window sends', () => {
    ingest('invite', ics());
    const saved = invitations.saveInvitedEvent(edit({ title: 'Changed', startMs: at('2026-01-06T10:00'), endMs: at('2026-01-06T11:00'), location: 'Elsewhere', description: 'x', status: 'confirmed', reminderMinutes: 5 }))!;
    expect(saved).toMatchObject({ title: 'Team planning', startMs: at('2026-01-05T10:00'), location: '', status: 'tentative', reminderMinutes: 5 });
  });

  it('keeps one meeting\'s own time when only its reminder changes', () => {
    ingest('series', ics({ extra: DAILY }));
    invitations.saveInvitedEvent(edit({ reminderMinutes: 5, startMs: at('2026-01-06T18:00'), endMs: at('2026-01-06T19:00') }, '2026-01-06T10:00'));
    expect(shown()[1]!.event).toMatchObject({ startMs: at('2026-01-06T10:00'), reminderMinutes: 5 });
    // The same meeting again, by its own id, as the calendar passes it.
    const single = shown()[1]!.event;
    invitations.saveInvitedEvent({ ...single, id: single.id, scope: 'occurrence', reminderMinutes: 15 });
    expect(shown()[1]!.event).toMatchObject({ id: single.id, reminderMinutes: 15 });
    expect(shown()).toHaveLength(5);
  });

  // Breaks: a reminder for the whole series skips one meeting, or wipes the one set on it.
  it('changes the whole series, but not a meeting with its own choice', () => {
    ingest('series', ics({ extra: DAILY }));
    invitations.saveInvitedEvent(edit({ privateNotes: 'Mine' }, '2026-01-06T10:00'));
    invitations.saveInvitedEvent(edit({ reminderMinutes: 60 }, '2026-01-07T10:00'));
    invitations.saveInvitedEvent(edit({ reminderMinutes: 5 }));
    expect(shown().map(item => item.event.reminderMinutes)).toEqual([5, 5, 60, 5, 5]);
    expect(shown()[1]!.event.privateNotes).toBe('Mine');
  });

  it('refuses a meeting that is not in the series, an unknown calendar and a bad reminder without changing anything', () => {
    ingest('series', ics({ extra: DAILY }));
    const before = shown();
    expect(() => invitations.saveInvitedEvent(edit({}, '2026-02-06T10:00'))).toThrow('does not belong');
    expect(() => invitations.saveInvitedEvent({ ...edit({}), scope: 'occurrence' })).toThrow('does not belong');
    expect(() => invitations.saveInvitedEvent(edit({ calendarId: 'gone' }))).toThrow('Calendar not found');
    expect(() => invitations.saveInvitedEvent(edit({ reminderMinutes: 99_999 }))).toThrow('Reminder');
    expect(shown()).toEqual(before);
  });

  // Breaks: the user's own events can no longer be edited, or one damaged invitation blocks every save.
  it('leaves the user\'s own events to the calendar', () => {
    const own = calendar.saveEvent({ ...edit0(), title: 'Dentist' });
    ingest('invite', ics());
    db.exec("INSERT INTO local_calendar_invitations(id, account_id, organizer, uid, data) VALUES ('x', 'x', 'x', 'x', '{')");
    expect(invitations.saveInvitedEvent({ ...own, title: 'Dentist, moved' })).toBeUndefined();
    expect(invitations.saveInvitedEvent({ ...own, id: undefined })).toBeUndefined();
    expect(invitations.saveInvitedEvent({ ...own, id: 'nobody' })).toBeUndefined();
  });
  const edit0 = (): LocalCalendarEventInput => ({ calendarId: calendar.getCalendars()[0]!.id, title: 'x', description: '', location: '', startMs: at('2026-01-05T10:00'), endMs: at('2026-01-05T11:00'), timeZone: 'UTC', allDay: false, busy: true, status: 'confirmed', reminderMinutes: null });
});
