/** Where a new event starts when no time was clicked (audit calendar-21, live note 28). */
import { describe, expect, it } from 'vitest';

import { newEventStart } from '../../../../../src/components/calendar/calendar-new-event';
import type { LocalCalendar, LocalCalendarEvent, LocalCalendarOccurrence } from '../../../../../src/types/local-calendar';

const at = (text: string) => Date.parse(`${text}Z`);
const calendar: LocalCalendar = { id: 'a', name: 'A', color: '#2563eb', provider: 'local', visible: true, blocksAvailability: true, isDefault: true };
const busy = (from: string, to: string, extra: Partial<LocalCalendarEvent> = {}): LocalCalendarOccurrence => {
  const event: LocalCalendarEvent = { id: from, calendarId: 'a', title: 'Busy', description: '', location: '', startMs: at(from), endMs: at(to), timeZone: 'UTC', allDay: false, busy: true, status: 'confirmed', reminderMinutes: null, updatedAt: 0, ...extra };
  return { eventId: event.id, occurrenceId: event.id, startMs: event.startMs, endMs: event.endMs, event };
};
const start = (date: string, now: string, occurrences: LocalCalendarOccurrence[] = [], preferences = { timeZone: 'UTC', workingStart: '09:00' }, calendars = [calendar]) => {
  const result = newEventStart(date, { nowMs: at(now), preferences, calendars, occurrences });
  return `${result.date} ${String(Math.floor(result.startMinute / 60)).padStart(2, '0')}:${String(result.startMinute % 60).padStart(2, '0')}`;
};

describe('the start of a new event', () => {
  // Breaks: a new event at 13:37 starts at 09:00, hours ago.
  it('is the next half hour today', () => {
    expect(start('2026-10-21', '2026-10-21T13:37')).toBe('2026-10-21 14:00');
    expect(start('2026-10-21', '2026-10-21T13:30')).toBe('2026-10-21 13:30');
    expect(start('2026-10-21', '2026-10-21T04:01')).toBe('2026-10-21 04:30');
  });
  it('is on the user\'s own clock', () => {
    expect(start('2026-10-21', '2026-10-20T20:07', [], { timeZone: 'Asia/Kolkata', workingStart: '09:00' })).toBe('2026-10-21 02:00');
  });
  // Breaks: the proposed time is one the user is already busy at.
  it('passes over busy time, with room for the whole event', () => {
    const day = [busy('2026-10-21T14:30', '2026-10-21T15:00'), busy('2026-10-21T15:00', '2026-10-21T16:10')];
    expect(start('2026-10-21', '2026-10-21T13:37', day)).toBe('2026-10-21 16:30');
    expect(start('2026-10-22', '2026-10-21T13:37', [busy('2026-10-22T09:00', '2026-10-22T09:30')])).toBe('2026-10-22 09:30');
  });
  // Breaks: a birthday, a cancelled meeting or a hidden calendar pushes every new event to the evening.
  it('ignores events that take no time', () => {
    const [from, to] = ['2026-10-21T14:00', '2026-10-21T18:00'];
    for (const extra of [{ allDay: true }, { status: 'cancelled' as const }, { busy: false }, { calendarId: 'hidden' }]) expect(start('2026-10-21', '2026-10-21T13:37', [busy(from, to, extra)], undefined, [calendar, { ...calendar, id: 'hidden', visible: false }])).toBe('2026-10-21 14:00');
  });
  it('is the start of the working day on another day, today late in the evening included', () => {
    expect(start('2026-10-23', '2026-10-21T13:37', [], { timeZone: 'UTC', workingStart: '08:15' })).toBe('2026-10-23 08:15');
    expect(start('2026-10-23', '2026-10-21T13:37', [busy('2026-10-23T08:00', '2026-10-23T08:20')], { timeZone: 'UTC', workingStart: '08:15' })).toBe('2026-10-23 08:30');
    expect(start('2026-10-21', '2026-10-21T23:40')).toBe('2026-10-22 09:00');
  });
  it('is the first half hour when the rest of the day is full, and never one the clocks skip', () => {
    expect(start('2026-10-21', '2026-10-21T20:10', [busy('2026-10-21T20:00', '2026-10-22T03:00')])).toBe('2026-10-21 20:30');
    expect(start('2026-03-08', '2026-03-08T06:45', [], { timeZone: 'America/New_York', workingStart: '09:00' })).toBe('2026-03-08 03:00');
  });
});
