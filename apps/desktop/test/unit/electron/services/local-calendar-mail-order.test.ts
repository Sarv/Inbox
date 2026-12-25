/**
 * Mail is read newest first when an account is added, and in any order after a
 * break. What the calendar shows in the end must not depend on it (audit
 * calendar-3): every case here is run in each order its emails can be read in.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../electron/services/core-db', () => ({ getCoreDb: () => { throw new Error('Use an isolated calendar database.'); } }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ registryAccountEmail: vi.fn() }));
vi.mock('../../../../electron/shared', () => ({ findStorageForEmail: vi.fn(), getAccountIdForStorage: vi.fn(), getAllAccountRuntimes: vi.fn(() => []), getMainWindow: vi.fn(), getSyncEngineFor: vi.fn() }));

import { CalendarMailSync, type CalendarMailTarget } from '../../../../electron/services/calendar-mail-sync';
import { LocalCalendarInvitationService } from '../../../../electron/services/local-calendar-invitations';
import { LocalCalendarService } from '../../../../electron/services/local-calendar-service';
import { invitationIcs, type InvitationIcsOptions } from '../../../helpers/invitation-ics';

const NOW = Date.parse('2026-01-05T08:00Z');
const range = { startMs: Date.parse('2026-01-05T00:00Z'), endMs: Date.parse('2026-01-27T00:00Z') };
const SECOND = Date.parse('2026-01-13T10:00Z');
let db: Database.Database;
let calendar: LocalCalendarService;
let invitations: LocalCalendarInvitationService;
const open = () => {
  db = new Database(':memory:'); calendar = new LocalCalendarService(db, () => NOW); invitations = new LocalCalendarInvitationService(db, () => NOW);
  calendar.savePreferences({ ...calendar.getPreferences(), timeZone: 'UTC' });
};
beforeEach(open);
afterEach(() => db.close());

const ingest = (emailId: string, text: string) => invitations.ingest({ accountId: 'a', accountEmail: 'me@example.com', fromAddress: 'organizer@example.com', emailId, ics: text });
/** The nth email the organizer sent. */
const sent = (n: number) => `20260105T0${n}0000Z`;
const at = (time: string) => [`DTSTART:20260106T${time}00Z`, `DTEND:20260106T${String(Number(time.slice(0, 2)) + 1).padStart(2, '0')}${time.slice(2)}00Z`];
/** Tuesdays 10:00-11:00 UTC. */
const series = (n: number, options: InvitationIcsOptions = {}): InvitationIcsOptions => ({ stamp: sent(n), times: at('1000'), ...options, extra: ['RRULE:FREQ=WEEKLY;BYDAY=TU', ...options.extra ?? []] });
/** The one on 13 January, now 15:00-16:00. */
const moved = (n: number, options: InvitationIcsOptions = {}): InvitationIcsOptions => ({ stamp: sent(n), times: ['DTSTART:20260113T150000Z', 'DTEND:20260113T160000Z'], ...options, extra: ['RECURRENCE-ID:20260113T100000Z', ...options.extra ?? []] });
const cancelled = (n: number, options: InvitationIcsOptions = {}): InvitationIcsOptions => moved(n, { ...options, method: 'CANCEL', times: [] });
const shown = () => calendar.snapshot(range).occurrences.map(item => `${new Date(item.startMs).toISOString().slice(5, 16)} ${item.event.title}`);
const starts = () => shown().map(line => line.slice(0, 11));
const mark = () => [...invitations.eventSources().values()].find(source => source.unreadChange)?.unreadChange;
const MOVED = ['01-06T10:00', '01-13T15:00', '01-20T10:00'];
const UNMOVED = ['01-06T10:00', '01-13T10:00', '01-20T10:00'];
const permutations = <T>(items: T[]): T[][] => items.length < 2 ? [items] : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]));

describe('the same mail in any order', () => {
  // Breaks: whether a moved meeting is shown at its new time, at its old one, or with a warning is decided by which
  // email was read first. After adding an account, that is the last one: every moved meeting was at its old time.
  it.each<[string, string[], string[]]>([
    ['a new title, same version', [invitationIcs(series(1)), invitationIcs(moved(2)), invitationIcs(series(3, { summary: 'Renamed' }))], MOVED],
    ['a new title, higher version', [invitationIcs(series(1)), invitationIcs(moved(2, { sequence: 1 })), invitationIcs(series(3, { sequence: 2, summary: 'Renamed' }))], MOVED],
    ['a move that did not raise the version', [invitationIcs(series(1)), invitationIcs(moved(2)), invitationIcs(series(3, { sequence: 1, summary: 'Renamed' }))], MOVED],
    ['new times', [invitationIcs(series(1)), invitationIcs(moved(2, { sequence: 1 })), invitationIcs(series(3, { sequence: 2, times: at('1200') }))], ['01-06T12:00', '01-13T12:00', '01-20T12:00']],
    ['longer meetings at the same hour', [invitationIcs(series(1)), invitationIcs(moved(2, { sequence: 1 })), invitationIcs(series(3, { sequence: 2, times: ['DTSTART:20260106T100000Z', 'DTEND:20260106T120000Z'] }))], UNMOVED],
    ['a list of its own changed meetings', [invitationIcs(series(1)), invitationIcs(moved(2, { sequence: 1 })), invitationIcs(series(3, { sequence: 1 }), [{ ...moved(3, { times: ['DTSTART:20260121T100000Z', 'DTEND:20260121T110000Z'] }), extra: ['RECURRENCE-ID:20260120T100000Z'] }])], ['01-06T10:00', '01-13T10:00', '01-21T10:00']],
    ['that day left out', [invitationIcs(series(1)), invitationIcs(moved(2)), invitationIcs(series(3, { extra: ['EXDATE:20260113T100000Z'] }))], ['01-06T10:00', '01-20T10:00']],
    ['that day left out and put back', [invitationIcs(moved(1)), invitationIcs(series(2, { extra: ['EXDATE:20260113T100000Z'] })), invitationIcs(series(3))], UNMOVED],
    ['the meeting moved twice', [invitationIcs(series(1)), invitationIcs(moved(2, { times: ['DTSTART:20260114T090000Z', 'DTEND:20260114T100000Z'] })), invitationIcs(moved(3)), invitationIcs(series(4, { summary: 'Renamed' }))], MOVED],
    ['the move called off', [invitationIcs(series(1)), invitationIcs(moved(2)), invitationIcs(cancelled(3)), invitationIcs(series(4, { sequence: 1, extra: ['EXDATE:20260113T100000Z'] }))], ['01-06T10:00', '01-20T10:00']],
    ['a move called off that the series has again', [invitationIcs(series(1)), invitationIcs(moved(2)), invitationIcs(cancelled(3)), invitationIcs(series(4))], UNMOVED],
    ['new times, and the old ones again', [invitationIcs(series(1)), invitationIcs(moved(2)), invitationIcs(series(3, { sequence: 1, times: at('1200') })), invitationIcs(series(4, { sequence: 2 }))], UNMOVED],
    ['new times, and the first title after them', [invitationIcs(series(1, { times: at('0900') })), invitationIcs(series(2, { sequence: 1 })), invitationIcs(moved(3, { sequence: 1 })), invitationIcs(series(4, { sequence: 2, summary: 'Renamed' }))], MOVED],
  ])('shows the same: %s', (_name, emails, expected) => {
    let first: string[] | undefined;
    for (const order of permutations(emails.map((_text, index) => index))) {
      db.close(); open();
      for (const index of order) ingest(`email-${index}`, emails[index]!);
      const label = `read as ${order.join(', ')}`;
      expect({ label, starts: starts(), mark: mark() }).toEqual({ label, starts: expected, mark: undefined });
      expect({ label, shown: shown() }).toEqual({ label, shown: first ??= shown() });
      // And once more: reading an email twice changes nothing.
      for (const index of order) expect(ingest(`email-${index}`, emails[index]!).status, label).toMatch(/stale|unchanged/);
      expect({ label, starts: starts(), mark: mark() }).toEqual({ label, starts: expected, mark: undefined });
    }
  });
});

describe('a move whose series is not known as it was then', () => {
  const later = (options: InvitationIcsOptions = {}) => invitationIcs(series(3, { sequence: 2, summary: 'Renamed', ...options }));
  // Breaks: the calendar shows a time as certain that the organizer may have changed, or drops the move without a word.
  it('is marked until an email tells, and then shown or let go', () => {
    ingest('title', later());
    expect(ingest('move', invitationIcs(moved(2, { sequence: 1 }))).status).toBe('updated');
    expect(starts()).toEqual(UNMOVED); expect(mark()).toEqual({ emailId: 'move', single: true, startMs: SECOND });
    // The email about the move still says what it was.
    expect(invitations.lookup({ accountId: 'a', emailId: 'move' })).toMatchObject({ startMs: Date.parse('2026-01-13T15:00Z') });
    expect(ingest('first', invitationIcs(series(1))).status).toBe('updated');
    expect(starts()).toEqual(MOVED); expect(mark()).toBeUndefined();
  });
  it('is let go when the first version turns out to have had other times', () => {
    ingest('title', later()); ingest('move', invitationIcs(moved(2, { sequence: 1 })));
    expect(ingest('first', invitationIcs(series(1, { times: ['DTSTART:20260106T100000Z', 'DTEND:20260106T103000Z'] }))).status).toBe('updated');
    expect(starts()).toEqual(UNMOVED); expect(mark()).toBeUndefined();
  });
  // Breaks: with two such moves only one is marked, and the other old time looks certain.
  it('marks the whole series when more than one of its meetings is uncertain', () => {
    ingest('title', later()); ingest('move', invitationIcs(moved(2, { sequence: 1 })));
    ingest('move-2', invitationIcs({ ...moved(2, { sequence: 1, times: ['DTSTART:20260121T100000Z', 'DTEND:20260121T110000Z'] }), extra: ['RECURRENCE-ID:20260120T100000Z'] }));
    expect(mark()).toEqual({ emailId: 'move-2', single: true });
    ingest('first', invitationIcs(series(1)));
    expect(starts()).toEqual(['01-06T10:00', '01-13T15:00', '01-21T10:00']); expect(mark()).toBeUndefined();
  });
  it('says nothing about a change that left the time alone', () => {
    ingest('title', later());
    expect(ingest('title-of-one', invitationIcs(moved(2, { sequence: 1, summary: 'Budget', times: ['DTSTART:20260113T100000Z', 'DTEND:20260113T110000Z'] }))).status).toBe('stale');
    expect(mark()).toBeUndefined();
    ingest('first', invitationIcs(series(1)));
    expect(shown()).toEqual(['01-06T10:00 Renamed', '01-13T10:00 Budget', '01-20T10:00 Renamed']);
  });
  // Breaks: the warning is on another day than the meeting for a whole-day series read in another zone.
  it('marks a whole day by its date, whatever zone is on screen', () => {
    const dates = (from: string, to: string) => [`DTSTART;VALUE=DATE:${from}`, `DTEND;VALUE=DATE:${to}`];
    const zone = (timeZone: string) => calendar.savePreferences({ ...calendar.getPreferences(), timeZone });
    zone('America/Los_Angeles');
    ingest('move', invitationIcs({ stamp: sent(2), sequence: 1, times: dates('20260115', '20260116'), extra: ['RECURRENCE-ID;VALUE=DATE:20260113'] }));
    zone('UTC');
    ingest('title', invitationIcs(series(3, { sequence: 2, times: dates('20260106', '20260107') })));
    zone('Asia/Kolkata');
    expect(mark()).toEqual({ emailId: 'move', single: true, startMs: Date.parse('2026-01-13T00:00Z') });
    ingest('first', invitationIcs(series(1, { times: dates('20260106', '20260107') })));
    expect(mark()).toBeUndefined();
    expect(calendar.snapshot(range).occurrences.map(item => item.event.startDate)).toContain('2026-01-15');
  });
  // Breaks: a refused change to the whole series loses its warning to one about a single meeting, or the other way round.
  it('keeps a mark for a change it could not read beside one it is not sure about', () => {
    ingest('title', later()); ingest('move', invitationIcs(moved(2, { sequence: 1 })));
    expect(() => ingest('range', invitationIcs({ stamp: sent(4), sequence: 3, times: ['DTSTART:20260113T150000Z', 'DTEND:20260113T160000Z'], extra: ['RECURRENCE-ID;RANGE=THISANDFUTURE:20260113T100000Z'] }))).toThrow('range changes');
    expect(mark()).toEqual({ emailId: 'range', single: false });
    ingest('move-again', invitationIcs(moved(5, { sequence: 3 })));
    expect(starts()).toEqual(MOVED); expect(mark()).toEqual({ emailId: 'range', single: false });
  });
  // Breaks: notes typed on a meeting that came alone are gone as soon as its series arrives.
  it('keeps the notes and reminder of a meeting that stood alone', () => {
    const { event } = ingest('move', invitationIcs(moved(2, { sequence: 1 })));
    invitations.saveInvitedEvent({ ...event!, privateNotes: 'Bring the plan', reminderMinutes: 45 });
    ingest('title', later());
    const at13 = () => calendar.snapshot(range).occurrences.find(item => item.startMs === SECOND || item.startMs === Date.parse('2026-01-13T15:00Z'))!;
    expect(starts()).toEqual(UNMOVED);
    expect(at13().event).toMatchObject({ title: 'Renamed', privateNotes: 'Bring the plan', reminderMinutes: 45 });
    ingest('first', invitationIcs(series(1)));
    expect(starts()).toEqual(MOVED);
    expect(at13().event).toMatchObject({ privateNotes: 'Bring the plan', reminderMinutes: 45 });
  });
});

describe('an older email beside what the user decided', () => {
  // Breaks: a meeting the user deleted returns because an old email about it, or about its series, is read later.
  it('does not bring back a deleted meeting or series', () => {
    const { event } = ingest('title', invitationIcs(series(3, { summary: 'Renamed' })));
    calendar.deleteEvent({ id: event!.id, scope: 'occurrence', occurrenceStartMs: SECOND });
    expect(ingest('move', invitationIcs(moved(2))).status).toBe('stale');
    expect(ingest('first', invitationIcs(series(1), [moved(1)])).status).toBe('stale');
    expect(starts()).toEqual(['01-06T10:00', '01-20T10:00']);
    calendar.deleteEvent({ id: event!.id });
    expect(ingest('zero', invitationIcs(series(0), [moved(0)])).status).toBe('stale');
    expect(starts()).toEqual([]);
  });
  // Breaks: the user deletes a meeting that was once cancelled and put back, and the next update brings it back again.
  it('leaves a meeting deleted that an earlier, replaced cancellation was about', () => {
    ingest('series', invitationIcs(series(1))); ingest('cancel', invitationIcs(cancelled(2)));
    const { event } = ingest('back', invitationIcs(series(3)));
    expect(starts()).toEqual(UNMOVED);
    calendar.deleteEvent({ id: event!.id, scope: 'occurrence', occurrenceStartMs: SECOND });
    ingest('title', invitationIcs(series(4, { summary: 'Renamed' })));
    expect(starts()).toEqual(['01-06T10:00', '01-20T10:00']);
    expect(ingest('move', invitationIcs(moved(5))).status).toBe('stale');
    expect(starts()).toEqual(['01-06T10:00', '01-20T10:00']);
  });
  // Breaks: the organizer leaves the old date of a moved meeting out of the series, as some calendars do. The user deletes
  // the moved meeting, and the next email about the series or that meeting brings it back.
  it('leaves a moved meeting deleted whose old date the series leaves out', () => {
    const without = { extra: ['EXDATE:20260113T100000Z'] };
    const { event } = ingest('series', invitationIcs(series(2, without)));
    const { event: single } = ingest('move', invitationIcs(moved(3)));
    expect(starts()).toEqual(MOVED);
    calendar.deleteEvent({ id: single!.id, scope: 'occurrence' });
    expect(starts()).toEqual(['01-06T10:00', '01-20T10:00']);
    // Another meeting changes, in an older email of the series.
    expect(ingest('older', invitationIcs(series(1, without), [{ ...moved(4, { times: ['DTSTART:20260121T100000Z', 'DTEND:20260121T110000Z'] }), extra: ['RECURRENCE-ID:20260120T100000Z'] }])).status).toBe('updated');
    expect(starts()).toEqual(['01-06T10:00', '01-21T10:00']);
    expect(ingest('move-2', invitationIcs(moved(5))).status).toBe('stale');
    ingest('title', invitationIcs(series(6)));
    expect(starts()).toEqual(['01-06T10:00', '01-21T10:00']);
    expect(calendar.getEvent(event!.id)).toBeDefined();
  });
  // Breaks: the same meeting comes back with the second update after it was deleted, because only the first one still knew why it was gone.
  it.each<[string, InvitationIcsOptions, InvitationIcsOptions[]]>([
    ['with new titles', {}, []],
    ['with new versions', { sequence: 1 }, []],
    ['with a list of its own changed meetings', { sequence: 1 }, [{ ...moved(4, { sequence: 1, times: ['DTSTART:20260121T100000Z', 'DTEND:20260121T110000Z'] }), extra: ['RECURRENCE-ID:20260120T100000Z'] }]],
  ])('leaves it deleted through every later update (%s)', (_name, options, changes) => {
    ingest('series', invitationIcs(series(2, { extra: ['EXDATE:20260113T100000Z'] })));
    calendar.deleteEvent({ id: ingest('move', invitationIcs(moved(3))).event!.id, scope: 'occurrence' });
    const rest = changes.length ? ['01-06T10:00', '01-21T10:00'] : ['01-06T10:00', '01-20T10:00'];
    ingest('first', invitationIcs(series(4, { ...options, extra: ['EXDATE:20260113T100000Z'] }), changes)); expect(starts()).toEqual(rest);
    ingest('second', invitationIcs(series(5, options))); expect(starts()).toEqual(rest);
    ingest('third', invitationIcs(series(6, { sequence: 7 }))); expect(starts()).toEqual(rest);
  });
  it('changes nothing of a cancelled series', () => {
    ingest('series', invitationIcs(series(1))); ingest('cancel', invitationIcs(series(5, { method: 'CANCEL', sequence: 1 })));
    expect(ingest('older', invitationIcs(series(3), [moved(3)])).status).toBe('stale');
    expect(ingest('older-cancel', invitationIcs(series(2, { method: 'CANCEL' }))).status).toBe('stale');
    expect(ingest('same-cancel', invitationIcs(series(5, { method: 'CANCEL', sequence: 1, summary: 'Other words' }))).status).toBe('stale');
    expect(calendar.snapshot(range).occurrences.map(item => item.event.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  });
});

describe('a change that waits for its series', () => {
  // Breaks: a meeting that stood alone disappears without a word when an older version of its series is read.
  it('says so when the series that arrives does not have that meeting', () => {
    ingest('move', invitationIcs({ ...moved(3, { sequence: 1 }), extra: ['RECURRENCE-ID:20260114T100000Z'] }));
    expect(starts()).toEqual(['01-13T15:00']);
    ingest('first', invitationIcs(series(1)));
    expect(starts()).toEqual(UNMOVED); expect(mark()).toEqual({ emailId: 'move', single: true });
    ingest('wednesdays', invitationIcs({ stamp: sent(2), sequence: 1, times: ['DTSTART:20260107T100000Z', 'DTEND:20260107T110000Z'], extra: ['RRULE:FREQ=WEEKLY;BYDAY=WE'] }));
    expect(starts()).toEqual(['01-07T10:00', '01-13T15:00', '01-21T10:00']); expect(mark()).toBeUndefined();
  });
  it('says so too when an older email of the series lists it', () => {
    ingest('title', invitationIcs(series(3)));
    ingest('older', invitationIcs(series(1), [{ ...moved(4, { sequence: 1 }), extra: ['RECURRENCE-ID:20260114T100000Z'] }]));
    expect(starts()).toEqual(UNMOVED); expect(mark()).toEqual({ emailId: 'older', single: true });
  });
});

describe('an older change the app cannot read', () => {
  const odd = (n: number, options: InvitationIcsOptions = {}) => invitationIcs(moved(n, { ...options, extra: ['TRANSP:SOMETIMES'] }));
  const refuse = (emailId: string, text: string) => { try { ingest(emailId, text); return 'read'; } catch (error) { return (error as { marked: boolean }).marked; } };
  // Breaks: the old time looks certain because a new title was read before the change nobody could read.
  it('marks its meeting although a newer title was read first', () => {
    ingest('first', invitationIcs(series(1))); ingest('title', invitationIcs(series(3, { summary: 'Renamed' })));
    expect(refuse('odd', odd(2))).toBe(true);
    expect(mark()).toEqual({ emailId: 'odd', single: true, startMs: SECOND });
    // A version with a list of its own settles it, even one read later than the title.
    expect(ingest('list', invitationIcs(series(3, { sequence: 0 }), [{ ...moved(3), extra: ['RECURRENCE-ID:20260120T100000Z'], times: ['DTSTART:20260120T100000Z', 'DTEND:20260120T110000Z'] }])).status).toBe('updated');
    expect(mark()).toBeUndefined();
  });
  // Breaks: a warning is put on a time the organizer has confirmed since, or on one a later version replaced.
  it('marks nothing that a later email settled', () => {
    ingest('first', invitationIcs(series(1))); ingest('readable', invitationIcs(moved(3)));
    expect(refuse('odd', odd(2))).toBe(false);
    ingest('times', invitationIcs(series(5, { sequence: 1, times: at('1200') })));
    expect(refuse('odd-2', odd(4))).toBe(false);
    expect(mark()).toBeUndefined();
  });
  it('takes a mark away when an older email shows that new times replaced the change', () => {
    ingest('title', invitationIcs(series(3, { sequence: 2 })));
    expect(refuse('odd', odd(2, { sequence: 1 }))).toBe(true);
    expect(ingest('first', invitationIcs(series(1, { times: ['DTSTART:20260106T100000Z', 'DTEND:20260106T103000Z'] }))).status).toBe('updated');
    expect(mark()).toBeUndefined();
  });
});

describe('the email behind a meeting', () => {
  const emailOf = (id: string) => invitations.eventSources().get(id)?.emailId;
  // Breaks: "Open email" on a meeting opens an old version of the invitation, or a reminder of another meeting of the
  // series, because that was read last.
  it('is the organizer\'s latest about it, whichever was read last', () => {
    const { event } = ingest('title', invitationIcs(series(5, { sequence: 1, summary: 'Renamed' })));
    ingest('first', invitationIcs(series(1)));
    expect(emailOf(event!.id)).toBe('title');
    ingest('move-2', invitationIcs(moved(4, { sequence: 1 }))); ingest('move-1', invitationIcs(moved(2)));
    const single = calendar.getOccurrence(event!.id, SECOND)!;
    expect(emailOf(single.id)).toBe('move-2');
    // One about a single meeting never stands for the series, however new.
    ingest('cancel', invitationIcs({ ...cancelled(7, { sequence: 9 }), extra: ['RECURRENCE-ID:20260120T100000Z'] }));
    expect(emailOf(event!.id)).toBe('title');
  });
  // Breaks: after the update of the app the email opened is still an old one, although the present one is known by now.
  it('gives an email of the present version precedence over mail read before the order was kept', () => {
    const { event } = ingest('title', invitationIcs(series(5, { sequence: 1, summary: 'Renamed' })));
    ingest('first', invitationIcs(series(1)));
    // As before the update of the app: both saved, the older one last, neither with its version.
    db.exec('ALTER TABLE local_calendar_invitation_emails DROP COLUMN sequence; ALTER TABLE local_calendar_invitation_emails DROP COLUMN dtstamp_ms;');
    invitations = new LocalCalendarInvitationService(db, () => NOW);
    expect(emailOf(event!.id)).toBe('first');
    // An email of an even older version is no better; the present one, opened once more, is.
    ingest('zero', invitationIcs(series(0)));
    expect(emailOf(event!.id)).toBe('first');
    ingest('title', invitationIcs(series(5, { sequence: 1, summary: 'Renamed' })));
    expect(emailOf(event!.id)).toBe('title');
  });
  // Breaks: one damaged record takes "Open email" away from every meeting.
  it('skips a record it cannot read', () => {
    const { event } = ingest('title', invitationIcs(series(1)));
    ingest('other', invitationIcs(series(1, { uid: 'other' })));
    db.prepare("UPDATE local_calendar_invitations SET data='{' WHERE uid='other'").run();
    expect([...invitations.eventSources().keys()]).toEqual([event!.id]);
  });
});

describe('after an update of the app', () => {
  const sync = (texts: Record<string, string>) => new CalendarMailSync({ database: () => db, changed: vi.fn(), clock: () => NOW, ingest: input => invitations.ingest(input), resolve: async (_account, id) => ({ accountEmail: 'me@example.com', folder: { path: 'INBOX' }, fetchIcs: async () => null, storeIcs: async () => {},
    email: { id, folderId: 'inbox', fromAddress: 'organizer@example.com', calendarIcs: texts[id]!, tags: '', uid: 1 } as CalendarMailTarget['email'] }) });
  /** As the previous version left it: series and title saved without what is remembered now, the move refused. */
  const upgraded = async (title: string, move: string) => {
    const texts = { title, first: invitationIcs(series(1)), move };
    ingest('title', texts.title); ingest('first', texts.first);
    db.prepare("UPDATE local_calendar_invitations SET data=json_remove(data,'$.timesSince','$.otherTimesAt','$.listedAt','$.datesLeftOut')").run();
    const work = sync(texts);
    for (const id of ['title', 'first', 'move']) work.enqueue('a', id);
    db.prepare("UPDATE local_calendar_mail_work SET state='done',reader_version=3").run();
    db.prepare("UPDATE local_calendar_mail_work SET state='ignored' WHERE email_id='move'").run();
    await sync(texts).drain();
  };
  // Breaks: every meeting moved before the update stays at its old time for good.
  it('moves a meeting whose email the previous version refused, although a newer title was read', async () => {
    await upgraded(invitationIcs(series(3, { summary: 'Renamed' })), invitationIcs(moved(2)));
    expect(starts()).toEqual(MOVED); expect(mark()).toBeUndefined();
  });
  // A known gap: the previous version did not keep what the first email said, so this one can only be marked.
  it('marks the meeting when the title raised the version', async () => {
    await upgraded(invitationIcs(series(3, { sequence: 2, summary: 'Renamed' })), invitationIcs(moved(2, { sequence: 1 })));
    expect(starts()).toEqual(UNMOVED); expect(mark()).toEqual({ emailId: 'move', single: true, startMs: SECOND });
    // A further title changes nothing about it; the first email, read once more, does.
    ingest('title-2', invitationIcs(series(4, { sequence: 3, summary: 'Again' })));
    expect(mark()).toEqual({ emailId: 'move', single: true, startMs: SECOND });
    ingest('first', invitationIcs(series(1)));
    expect(starts()).toEqual(MOVED); expect(mark()).toBeUndefined();
  });
});
