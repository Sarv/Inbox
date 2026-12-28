import type { LocalCalendar, LocalCalendarOccurrence, LocalCalendarPreferences } from '../../types/local-calendar';
import { addLocalDays, dateInTimeZone, wallClockToInstant } from '../../utils/local-calendar';

import { wallMinute } from './calendar-layout';

/** How long a new event is until the user says otherwise. */
export const NEW_EVENT_MINUTES = 60;

interface NewEventContext {
  nowMs: number;
  preferences: Pick<LocalCalendarPreferences, 'timeZone' | 'workingStart'>;
  calendars: LocalCalendar[];
  occurrences: LocalCalendarOccurrence[];
}

const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/**
 * When a new event starts if the user did not click a time: the next half hour
 * from now on with room for it, or, on another day, the first one of the
 * working day. Whole-day events and hidden calendars do not take room. Late in
 * the evening, when today has no half hour left, it is tomorrow's working day.
 */
export function newEventStart(date: string, { nowMs, preferences, calendars, occurrences }: NewEventContext): { date: string; startMinute: number } {
  const { timeZone } = preferences;
  const [hour, minute] = preferences.workingStart.split(':').map(Number) as [number, number];
  const halfHour = (value: number) => Math.ceil(value / 30) * 30;
  const isToday = date === dateInTimeZone(nowMs, timeZone);
  const fromNow = halfHour(wallMinute(nowMs, timeZone));
  const day = isToday && fromNow >= 1440 ? addLocalDays(date, 1) : date;
  const from = isToday && fromNow < 1440 ? fromNow : hour * 60 + minute;
  const visible = new Set(calendars.filter(calendar => calendar.visible).map(calendar => calendar.id));
  const taken = occurrences.filter(({ event }) => event.busy && !event.allDay && event.status !== 'cancelled' && visible.has(event.calendarId));
  for (let start = from; start < 1440; start += start % 30 ? 30 - start % 30 : 30) {
    try {
      const startMs = wallClockToInstant(`${day}T${clock(start)}`, timeZone);
      if (!taken.some(item => item.startMs < startMs + NEW_EVENT_MINUTES * 60_000 && item.endMs > startMs)) return { date: day, startMinute: start };
    } catch { /* The clocks skip this half hour. */ }
  }
  return { date: day, startMinute: from };
}
