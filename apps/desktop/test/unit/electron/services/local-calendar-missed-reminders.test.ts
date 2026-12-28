/** Reminders that became due while the computer slept, and ones the user put off (audit calendar-11). */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../electron/services/core-db', () => ({ getCoreDb: () => { throw new Error('Use an isolated calendar database.'); } }));

import { LocalCalendarService } from '../../../../electron/services/local-calendar-service';
import type { LocalCalendarEventInput } from '../../../../src/types/local-calendar';

const MINUTE = 60_000; const HOUR = 60 * MINUTE;
const at = (text: string) => Date.parse(`${text}Z`);
let db: Database.Database;
let service: LocalCalendarService;
let now: number;
const save = (value: Partial<LocalCalendarEventInput> = {}) => service.saveEvent({ calendarId: service.getCalendars()[0]!.id, title: 'Flight', description: '', location: '', startMs: at('2026-01-07T10:00'), endMs: at('2026-01-07T12:00'), timeZone: 'UTC', allDay: false, busy: true, status: 'confirmed', reminderMinutes: 1440, ...value });
/** What a running app does every half minute. */
const check = () => { const due = service.dueReminders(); for (const reminder of due) service.markReminderDelivered(reminder.id); service.markRemindersChecked(); return due; };

beforeEach(() => { db = new Database(':memory:'); now = at('2026-01-05T08:00'); service = new LocalCalendarService(db, () => now); });
afterEach(() => db.close());

describe('a reminder that became due while nothing was checking', () => {
  // Breaks: the laptop is closed at the reminder's time and the flight is never mentioned, although it is still ahead.
  it('is shown once when the app is back, also after a restart', () => {
    save(); check();
    now = at('2026-01-06T09:00'); expect(check()).toEqual([]);
    now = at('2026-01-06T20:00'); service = new LocalCalendarService(db, () => now);
    expect(check()).toMatchObject([{ title: 'Flight', late: true }]);
    now += MINUTE; expect(check()).toEqual([]);
    service = new LocalCalendarService(db, () => now); expect(check()).toEqual([]);
  });

  // Breaks: a reminder that comes on time is worded as a missed one.
  it('is not called late when it comes on time', () => {
    save(); check(); now = at('2026-01-06T10:00') + 30_000;
    const [reminder] = check(); expect(reminder).toBeDefined(); expect(reminder).not.toHaveProperty('late');
  });

  // Breaks: Monday starts with reminders for all of last week's meetings.
  it('is dropped once its event has started, except within the half hour as before', () => {
    save(); check(); now = at('2026-01-07T10:00') + 1; expect(check()).toEqual([]);
    const short = save({ startMs: now + 5 * MINUTE, endMs: now + HOUR, reminderMinutes: 5 }); check(); expect(short.reminderMinutes).toBe(5);
    save({ title: 'Just begun', startMs: now + 6 * MINUTE, endMs: now + HOUR, reminderMinutes: 5 });
    now += 20 * MINUTE; expect(check()).toMatchObject([{ title: 'Just begun', late: true }]);
  });

  // Breaks: making an event for tomorrow afternoon with "1 day before" reminds of it at once.
  it('does not come for an event made after its reminder\'s time', () => {
    check(); now = at('2026-01-06T15:00'); check(); now += MINUTE; save();
    expect(check()).toEqual([]);
    now = at('2026-01-06T20:00'); expect(check()).toEqual([]);
  });

  // Breaks: an organizer who only corrects the agenda while the laptop is closed takes the user's reminder away.
  it('comes when the event was changed in the meantime', () => {
    const { id } = save(); check(); now = at('2026-01-06T20:00');
    save({ id, title: 'Flight, gate B' });
    expect(check()).toMatchObject([{ title: 'Flight, gate B', late: true }]);
  });

  // Breaks: on the first start of this version, the reminder of an event that was made in time is lost once more.
  it('is known by the event\'s age before the first check was recorded', () => {
    save(); now = at('2026-01-06T20:00'); expect(service.dueReminders()).toHaveLength(1);
    save({ title: 'Made late' }); expect(service.dueReminders()).toHaveLength(1);
    db.prepare("INSERT INTO local_calendar_meta(key, value) VALUES ('reminders_checked', 'damaged')").run();
    expect(service.dueReminders()).toHaveLength(1);
  });

  // Breaks: the calendar database is written twice a minute for nothing; or a clock set back stops the record for good.
  it('records its checks at most every ten minutes, and again after the clock was set back', () => {
    const checked = () => (db.prepare("SELECT value FROM local_calendar_meta WHERE key = 'reminders_checked'").get() as { value: string }).value;
    check(); const first = checked(); now += 9 * MINUTE; check(); expect(checked()).toBe(first);
    now += MINUTE; check(); expect(checked()).toBe(String(now));
    now -= 3 * HOUR; check(); expect(checked()).toBe(String(now));
  });
});

describe('putting a reminder off', () => {
  const soon = { startMs: at('2026-01-05T08:10'), endMs: at('2026-01-05T09:00'), reminderMinutes: 15 };
  const occurrence = () => service.snapshot({ startMs: at('2026-01-05T00:00'), endMs: at('2026-01-12T00:00') }).occurrences[0]!;
  const snooze = (minutes: number, value = occurrence()) => service.snoozeReminder({ occurrenceId: value.occurrenceId, startMs: value.startMs, minutes });

  // Breaks: "Remind me again in 5 minutes" does nothing, comes back every half minute, or is lost by a restart.
  it('reminds once more at that time, also after a restart', () => {
    save(soon); expect(check()).toHaveLength(1);
    expect(snooze(5)).toEqual({ dueAt: now + 5 * MINUTE });
    now += 4 * MINUTE; expect(check()).toEqual([]);
    service = new LocalCalendarService(db, () => now); now += MINUTE;
    expect(check()).toMatchObject([{ title: 'Flight', startMs: soon.startMs, late: true }]);
    expect(check()).toEqual([]);
  });
  it('can be put off again, and only the last time counts', () => {
    save(soon); check(); snooze(5); snooze(15);
    now += 5 * MINUTE; expect(check()).toEqual([]);
    now += 10 * MINUTE; expect(check()).toHaveLength(1);
    snooze(5); now += 5 * MINUTE; expect(check()).toHaveLength(1);
  });

  // Breaks: a snoozed reminder comes for a meeting that was cancelled or deleted, or names the old time of a moved one.
  it('follows the event', () => {
    const { id } = save(soon); check(); snooze(5);
    save({ ...soon, id, startMs: soon.startMs + HOUR, endMs: soon.endMs + HOUR }); now += 5 * MINUTE;
    expect(check()).toMatchObject([{ startMs: soon.startMs + HOUR }]);
    snooze(5); save({ ...soon, id, startMs: soon.startMs + HOUR, endMs: soon.endMs + HOUR, status: 'cancelled' }); now += 5 * MINUTE; expect(check()).toEqual([]);
    service.deleteEvent({ id }); expect(check()).toEqual([]);
    now += 25 * HOUR; check(); expect(db.prepare('SELECT * FROM local_calendar_snoozes').all()).toEqual([]);
  });
  it('is about one meeting of a series, not the next one', () => {
    save({ ...soon, recurrence: { frequency: 'daily', interval: 1 } }); check(); snooze(5); now += 5 * MINUTE;
    expect(check()).toMatchObject([{ startMs: soon.startMs }]);
    expect(check()).toEqual([]);
  });

  // Breaks: any number from the window becomes a reminder, for an event that does not exist or is over by then.
  it('is refused for another time, a missing event and one that is over by then', () => {
    save(soon); const item = occurrence();
    for (const minutes of [0, 7, -5, 1.5, 1440, '5' as unknown as number]) expect(() => snooze(minutes)).toThrow('Choose 5 or 15 minutes.');
    expect(() => snooze(5, { ...item, occurrenceId: 'other' })).toThrow('Event not found.');
    expect(() => snooze(5, { ...item, startMs: item.startMs + 1 })).toThrow('Event not found.');
    expect(() => service.snoozeReminder({ occurrenceId: item.occurrenceId, startMs: Number.NaN, minutes: 5 })).toThrow('Event not found.');
    now = soon.endMs - 10 * MINUTE; expect(snooze(5)).toEqual({ dueAt: soon.endMs - 5 * MINUTE });
    expect(() => snooze(15)).toThrow('This event is over by then.');
    service.saveEvent({ ...item.event, status: 'cancelled' }); expect(() => snooze(5)).toThrow('Event not found.');
  });
});
