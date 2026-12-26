/**
 * Series saved by the previous version of the app still show the dates their
 * organizer left out of them (EXDATE), and their email is never read again.
 * The app puts them right once, before it adds the default reminder.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../electron/services/core-db', () => ({ getCoreDb: () => { throw new Error('Use an isolated calendar database.'); } }));

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { LocalCalendarInvitationService } from '../../../../electron/services/local-calendar-invitations';
import { LocalCalendarService } from '../../../../electron/services/local-calendar-service';
import { invitationIcs, type InvitationIcsOptions } from '../../../helpers/invitation-ics';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(700) });

const NOW = Date.parse('2026-01-05T08:00Z');
const FIRST = Date.parse('2026-01-06T10:00Z');
const SECOND = Date.parse('2026-01-13T10:00Z');
let db: Database.Database;
let calendar: LocalCalendarService;
let invitations: LocalCalendarInvitationService;
beforeEach(() => {
  db = new Database(':memory:'); calendar = new LocalCalendarService(db, () => NOW); invitations = new LocalCalendarInvitationService(db, () => NOW);
  calendar.savePreferences({ ...calendar.getPreferences(), timeZone: 'UTC' });
});
afterEach(() => db.close());

const ingest = (uid: string, options: InvitationIcsOptions = {}) => invitations.ingest({ accountId: 'a', accountEmail: 'me@example.com', fromAddress: 'organizer@example.com', emailId: uid,
  ics: invitationIcs({ uid, times: ['DTSTART:20260106T100000Z', 'DTEND:20260106T110000Z'], ...options, extra: [...options.extra ?? ['RRULE:FREQ=WEEKLY;BYDAY=TU', 'EXDATE:20260113T100000Z']] }) }).event!.id;
/** As the previous version left it: on the calendar with every date, and no word about what was left out. */
const asBefore = () => {
  db.exec("UPDATE local_calendar_events SET data=json_remove(data,'$.excludedStarts') WHERE parent_id IS NULL");
  db.exec("UPDATE local_calendar_invitations SET data=json_remove(data,'$.datesLeftOut','$.timesSince') WHERE json_valid(data)");
};
const starts = (id: string) => calendar.snapshot({ startMs: FIRST - 1, endMs: Date.parse('2026-01-27T00:00Z') }).occurrences.filter(item => item.eventId === id).map(item => new Date(item.startMs).toISOString().slice(5, 16));

describe('dates an organizer left out of a series saved before', () => {
  // Breaks: a meeting that does not take place stays on the calendar after the update of the app, and now rings too.
  it('come off the calendar once, and what the user deletes or gets back later is left alone', () => {
    const id = ingest('weekly'); const other = ingest('other', { extra: ['RRULE:FREQ=WEEKLY;BYDAY=TU'] });
    asBefore();
    expect(starts(id)).toEqual(['01-06T10:00', '01-13T10:00', '01-20T10:00']);
    expect(invitations.applyLeftOutDates()).toEqual({ changed: 1, done: true });
    expect(starts(id)).toEqual(['01-06T10:00', '01-20T10:00']);
    expect(starts(other)).toHaveLength(3);
    expect(calendar.dueReminders(SECOND)).toEqual([]);
    expect(invitations.applyLeftOutDates()).toEqual({ changed: 0, done: true });
  });
  // Breaks: the user's own version of that one meeting is deleted, or a meeting they deleted comes back.
  it('do not take a meeting the user set apart, and keep the ones they deleted off', () => {
    const id = ingest('weekly', { extra: ['RRULE:FREQ=WEEKLY;BYDAY=TU', 'EXDATE:20260113T100000Z', 'EXDATE:20260106T100000Z'] });
    asBefore();
    const own = calendar.occurrenceOf(calendar.getEvent(id)!, SECOND)!;
    invitations.saveInvitedEvent({ ...own, id, scope: 'occurrence', occurrenceStartMs: SECOND, privateNotes: 'Mine' });
    calendar.deleteEvent({ id, scope: 'occurrence', occurrenceStartMs: Date.parse('2026-01-20T10:00Z') });
    expect(invitations.applyLeftOutDates().changed).toBe(1);
    expect(starts(id)).toEqual(['01-13T10:00']);
    expect(calendar.getOccurrence(id, SECOND)).toMatchObject({ privateNotes: 'Mine' });
  });
  it('leave a series the user gave other times in the older version as it is', () => {
    const id = ingest('weekly'); asBefore();
    calendar.saveEvent({ ...calendar.getEvent(id)!, startMs: FIRST + 3_600_000, endMs: FIRST + 7_200_000, title: 'Mine' });
    expect(invitations.applyLeftOutDates()).toEqual({ changed: 0, done: true });
    expect(starts(id)).toHaveLength(3); expect(calendar.getEvent(id)!.title).toBe('Mine');
  });
  it('pass over series that were deleted or cancelled, and records that cannot be read', () => {
    const [deleted, cancelled, damaged, odd, good] = ['deleted', 'cancelled', 'damaged', 'odd', 'good'].map(uid => ingest(uid));
    asBefore();
    calendar.deleteEvent({ id: deleted! });
    db.exec("UPDATE local_calendar_invitations SET data=json_set(data,'$.seriesCancelled',json('true')) WHERE uid='cancelled'");
    db.exec("UPDATE local_calendar_invitations SET data=json_set(data,'$.title',1) WHERE uid='damaged'");
    db.exec("UPDATE local_calendar_invitations SET data=json_set(data,'$.replyTemplate','EXDATE') WHERE uid='odd'");
    expect(invitations.applyLeftOutDates()).toEqual({ changed: 1, done: true });
    expect([cancelled, damaged, odd, good].map(id => starts(id!).length)).toEqual([3, 3, 3, 2]);
  });
  // Breaks: a failed write counts as done, and the meeting stays for good.
  it('are tried again after a failure', () => {
    const id = ingest('weekly'); asBefore();
    db.exec("CREATE TRIGGER fail BEFORE UPDATE ON local_calendar_events BEGIN SELECT RAISE(ABORT, 'fixture'); END;");
    expect(() => invitations.applyLeftOutDates()).toThrow('fixture');
    db.exec('DROP TRIGGER fail');
    expect(invitations.applyLeftOutDates()).toEqual({ changed: 1, done: true });
    expect(starts(id)).toHaveLength(2);
  });
  // Breaks: a few endless series sent by a stranger hold up the start of the app for a minute, or keep the others from being put right.
  it('are looked up in rounds when there is much to look at', () => {
    const long = (uid: string) => ingest(uid, { extra: ['RRULE:FREQ=MONTHLY;COUNT=1000', 'EXDATE:20260206T100000Z', 'EXDATE:20860206T100000Z'] });
    const ids = [long('one'), long('two'), ingest('weekly')];
    asBefore();
    const rounds: Array<{ changed: number; done: boolean }> = [];
    do rounds.push(invitations.applyLeftOutDates()); while (!rounds.at(-1)!.done && rounds.length < 9);
    expect(rounds).toEqual([{ changed: 1, done: false }, { changed: 2, done: true }]);
    expect(ids.map(id => calendar.getEvent(id)!.excludedStarts?.length)).toEqual([2, 2, 1]);
  });
  it('give up on a series too long to look at even by itself', () => {
    const id = ingest('weekly'); asBefore();
    db.exec("UPDATE local_calendar_invitations SET data=json_replace(data,'$.replyTemplate',replace(replace(json_extract(data,'$.replyTemplate'),'RRULE:FREQ=WEEKLY;BYDAY=TU','RRULE:FREQ=MONTHLY;COUNT=2000'),'20260113T','21900106T'))");
    expect(invitations.applyLeftOutDates()).toEqual({ changed: 0, done: true });
    expect(starts(id)).toHaveLength(3);
    expect(invitations.applyLeftOutDates()).toEqual({ changed: 0, done: true });
  });
});
