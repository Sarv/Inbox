import type { LocalCalendarEventSource, LocalCalendarOccurrence, LocalCalendarRange, LocalCalendarRecurrence, LocalCalendarSnapshot } from '../../types/local-calendar';
import { dateRange, formatDateTime } from '../../utils/clock';
import { addLocalDays, dateInTimeZone, instantToWallClock, startOfLocalDate, timeInOtherZone } from '../../utils/local-calendar';

export type CalendarView = 'agenda' | 'day' | 'week' | 'month';

export function monthDates(date: string): string[] {
  const first = `${date.slice(0, 7)}-01`;
  const offset = (new Date(`${first}T12:00:00Z`).getUTCDay() + 6) % 7;
  const end = new Date(`${first}T12:00:00Z`);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const daysInMonth = end.getUTCDate();
  const start = addLocalDays(first, -offset);
  return Array.from({ length: Math.ceil((offset + daysInMonth) / 7) * 7 }, (_, index) => addLocalDays(start, index));
}

export function viewDates(view: CalendarView, date: string): string[] {
  if (view === 'month') return monthDates(date);
  const first = date;
  const weekday = new Date(`${first}T12:00:00Z`).getUTCDay();
  const start = view === 'week' ? addLocalDays(first, -((weekday + 6) % 7)) : first;
  const days = view === 'week' ? 7 : view === 'agenda' ? 30 : 1;
  return Array.from({ length: days }, (_, index) => addLocalDays(start, index));
}

export function viewRange(view: CalendarView, date: string, timeZone: string): LocalCalendarRange {
  const dates = viewDates(view, date);
  const startMs = startOfLocalDate(dates[0]!, timeZone);
  const endMs = startOfLocalDate(addLocalDays(dates[dates.length - 1]!, 1), timeZone);
  // A date skipped by an international date-line change has no events. The
  // minimal query still loads calendar metadata without creating a zero range.
  return { startMs, endMs: Math.max(startMs + 1, endMs) };
}

export function moveDate(view: CalendarView, date: string, direction: number): string {
  if (view !== 'month') return addLocalDays(date, direction * (view === 'day' ? 1 : view === 'week' ? 7 : 30));
  const value = new Date(`${date.slice(0, 7)}-01T12:00:00Z`);
  value.setUTCMonth(value.getUTCMonth() + direction);
  return value.toISOString().slice(0, 10);
}

export function dateLabel(date: string, options: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' }): string {
  return formatDateTime(Date.parse(`${date}T12:00:00Z`), { ...options, timeZone: 'UTC' });
}

/** When an event is, on the user's own clock. A whole-day event keeps its own dates everywhere. */
export function eventWhen(occurrence: LocalCalendarOccurrence, timeZone: string): string {
  const { event, startMs, endMs } = occurrence;
  const day = { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' } as const;
  if (!event.allDay) return dateRange(startMs, endMs, { ...day, hour: 'numeric', minute: '2-digit', timeZone });
  const noon = (date: string) => Date.parse(`${date}T12:00:00Z`);
  return `${dateRange(noon(dateInTimeZone(startMs, event.timeZone)), noon(addLocalDays(dateInTimeZone(endMs, event.timeZone), -1)), { ...day, timeZone: 'UTC' })}, all day`;
}

/** The event's time on its own clock when that reads differently from the user's; null otherwise. */
export function eventOwnTime(event: { allDay: boolean; timeZone: string }, startMs: number, timeZone: string): string | null {
  return event.allDay ? null : timeInOtherZone(startMs, event.timeZone, timeZone);
}

/** Whether an event's own weekdays are the user's too. In UTC, which {@link eventOwnTime} does not name, they need not be. */
export function onOwnClock(event: { allDay: boolean; timeZone: string }, startMs: number, timeZone: string): boolean {
  return event.allDay || instantToWallClock(startMs, event.timeZone) === instantToWallClock(startMs, timeZone);
}

/** The invitation an occurrence came from: its own, when the organizer changed only this one, or its series'. */
export function eventSource(occurrence: LocalCalendarOccurrence, sources: LocalCalendarSnapshot['sources']): LocalCalendarEventSource | undefined {
  return sources?.[occurrence.event.id] ?? sources?.[occurrence.eventId];
}

/** How an event stands when it is not simply on: a meeting the user declined, one they have not answered, one that was cancelled, or a tentative one. Null otherwise. */
export function eventStanding(event: { status: LocalCalendarOccurrence['event']['status'] }, source: LocalCalendarEventSource | undefined): 'declined' | 'cancelled' | 'not answered' | 'tentative' | null {
  // A meeting the user declined is kept as cancelled too, though it takes place.
  if (event.status === 'cancelled') return source?.response === 'declined' && !source.cancelled ? 'declined' : 'cancelled';
  if (event.status !== 'tentative') return null;
  // Accepted and tentative: the organizer has moved it since, and that time is not answered.
  return source?.response === 'needs-action' || source?.response === 'accepted' ? 'not answered' : 'tentative';
}

/** Says that the organizer sent a change the app could not apply, for the meetings it may be about; null for all others. */
export function unreadChangeText(occurrence: LocalCalendarOccurrence, source: LocalCalendarEventSource | undefined): string | null {
  const change = source?.unreadChange;
  if (!change || occurrence.event.status === 'cancelled') return null;
  if (change.startMs === undefined) return change.single ? 'The organizer changed one meeting of this series. Check the email for the right time.' : 'The organizer changed this meeting. Check the email for the details.';
  return change.startMs === (occurrence.event.originalStartMs ?? occurrence.startMs) ? 'The organizer changed this meeting. Check the email for the details.' : null;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The day of the month a monthly series starts on when some of its months do not have it (the 31st in April); null when all have it. */
export function skippedMonthDay(startDate: string, interval: number): number | null {
  const [, month, day] = startDate.split('-').map(Number) as [number, number, number];
  const lastDay = (step: number) => new Date(Date.UTC(2001, (month - 1 + step * interval) % 12 + 1, 0)).getUTCDate();
  return Array.from({ length: 12 }, (_, step) => lastDay(step)).some(last => last < day) ? day : null;
}

/** "29th", "30th", "31st": the only days a month can be without. */
export const monthDayName = (day: number): string => `${day}${day === 31 ? 'st' : 'th'}`;

/**
 * How a series that starts on `startDate` repeats, in words. Its days are the event's own: leave them out where the user's clock may show another day.
 */
export function recurrenceLabel({ frequency, interval, weekDays, until, count }: LocalCalendarRecurrence, startDate: string, ownDays = true): string {
  const unit = { daily: 'day', weekly: 'week', monthly: 'month' }[frequency];
  const days = frequency === 'weekly' && ownDays && weekDays?.length ? ` on ${[...weekDays].sort((a, b) => a - b).map(day => WEEKDAYS[day]).join(', ')}` : '';
  const skipped = frequency === 'monthly' ? skippedMonthDay(startDate, interval) : null;
  const short = skipped ? `${ownDays ? ` on the ${monthDayName(skipped)}` : ''} (skips shorter months)` : '';
  const end = until ? `, until ${dateLabel(until, { day: 'numeric', month: 'short', year: 'numeric' })}` : count ? `, ${count === 1 ? 'once' : `${count} times`}` : '';
  return `Every ${interval === 1 ? unit : `${interval} ${unit}s`}${days}${short}${end}`;
}

/** The same for a meeting that may not be on the calendar, for a user in `timeZone`. Its days are left out where the user's clock shows another day. */
export function meetingRepeats(repeats: LocalCalendarRecurrence, meeting: { startMs: number; timeZone: string; allDay: boolean }, timeZone: string): string {
  return recurrenceLabel(repeats, dateInTimeZone(meeting.startMs, meeting.timeZone), onOwnClock(meeting, meeting.startMs, timeZone));
}

/** The reminders offered in a list; a reminder from elsewhere (an imported event) is added to it. */
export function reminderChoices(current?: number | null): number[] {
  const choices = [0, 5, 10, 15, 30, 60, 1440];
  return typeof current === 'number' && !choices.includes(current) ? [...choices, current].sort((a, b) => a - b) : choices;
}

export function reminderLabel(minutes: number | null): string {
  if (minutes === null) return 'None';
  if (minutes === 0) return 'At start';
  const [count, unit] = minutes % 1440 === 0 ? [minutes / 1440, 'day'] : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'min'];
  return `${count} ${unit}${count > 1 && unit !== 'min' ? 's' : ''} before`;
}

export const compactInputClass = 'min-w-0 rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-50 [color-scheme:light] dark:[color-scheme:dark]';
export const inputClass = `w-full ${compactInputClass}`;
/** A label over its field, with room for the field's focus ring. */
export const fieldClass = 'flex flex-col gap-1.5 text-xs font-medium';
export const buttonClass = 'rounded-lg border border-border px-3 py-2 text-sm hover:bg-accent disabled:opacity-50';
