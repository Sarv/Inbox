import type { LocalCalendarOccurrence } from '../../types/local-calendar';
import { clockTime, dateRange, formatDateTime } from '../../utils/clock';
import { addLocalDays, dateInTimeZone, instantToWallClock, startOfLocalDate } from '../../utils/local-calendar';

export { monthDates as calendarMonthDates } from './calendar-view';

export function occurrenceOnDate(occurrence: LocalCalendarOccurrence, day: string, timeZone: string): boolean {
  const zone = occurrence.event.allDay ? occurrence.event.timeZone : timeZone;
  return dateInTimeZone(occurrence.startMs, zone) <= day
    && dateInTimeZone(Math.max(occurrence.startMs, occurrence.endMs - 1), zone) >= day;
}

export function wallMinute(ms: number, timeZone: string): number {
  const wall = instantToWallClock(ms, timeZone);
  return Number(wall.slice(11, 13)) * 60 + Number(wall.slice(14, 16));
}

/** A minute of the day as a time on the clock. */
export const minuteLabel = (minute: number): string => clockTime(minute * 60_000, 'UTC');

/** A time for a narrow place: "12 PM" for 12:00 PM. */
const shortTime = (time: string): string => time.replace(/:00(?=\s?[AP]M$)/, '');

/** Labels describe this visible day's portion; the hover retains the complete event. */
export function calendarDayTime(occurrence: LocalCalendarOccurrence, day: string, timeZone: string) {
  const time = (ms: number) => clockTime(ms, timeZone);
  const full = (ms: number) => formatDateTime(ms, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short', timeZone: occurrence.event.allDay ? occurrence.event.timeZone : timeZone });
  const boundary = occurrence.event.allDay ? 0 : startOfLocalDate(day, timeZone);
  const continuesBefore = !occurrence.event.allDay && occurrence.startMs < boundary;
  const continuesAfter = !occurrence.event.allDay && occurrence.endMs > startOfLocalDate(addLocalDays(day, 1), timeZone);
  const startLabel = occurrence.event.allDay ? 'All day' : continuesBefore ? time(boundary) : time(occurrence.startMs);
  const endLabel = occurrence.event.allDay ? '' : continuesAfter ? minuteLabel(0) : time(occurrence.endMs);
  const monthLabel = occurrence.event.allDay ? 'All day' : continuesBefore && continuesAfter ? 'Continues' : continuesBefore ? `Until ${shortTime(endLabel)}` : `${shortTime(startLabel)}${continuesAfter ? ' →' : ''}`;
  // Two times of one day share their AM or PM; a span over midnight would be written with its dates.
  const startMs = Math.max(boundary, occurrence.startMs);
  const oneDay = !continuesAfter && dateInTimeZone(startMs, timeZone) === dateInTimeZone(occurrence.endMs, timeZone);
  const rangeLabel = occurrence.event.allDay ? 'All day' : oneDay ? dateRange(startMs, occurrence.endMs, { hour: 'numeric', minute: '2-digit', timeZone }) : `${startLabel} – ${endLabel}`;
  return { startLabel, endLabel, monthLabel, continuesBefore, continuesAfter, rangeLabel, tooltip: `${full(occurrence.startMs)} – ${full(occurrence.endMs)}` };
}

export interface CalendarTimedSegment {
  occurrence: LocalCalendarOccurrence;
  startMinute: number;
  endMinute: number;
  continuesBefore: boolean;
  continuesAfter: boolean;
  column: number;
  columns: number;
}

/** Clip actual instants to real local-day boundaries before positioning in wall time. */
export function timedSegmentsForDate(occurrences: LocalCalendarOccurrence[], day: string, timeZone: string): CalendarTimedSegment[] {
  const boundary = startOfLocalDate(day, timeZone);
  const nextBoundary = startOfLocalDate(addLocalDays(day, 1), timeZone);
  if (nextBoundary <= boundary) return [];
  const segments = occurrences.filter(item => !item.event.allDay && item.startMs < nextBoundary && item.endMs > boundary).map(occurrence => {
    const start = Math.max(boundary, occurrence.startMs);
    const end = Math.min(nextBoundary, occurrence.endMs);
    const startMinute = wallMinute(start, timeZone);
    const wallEnd = end === nextBoundary ? 1440 : wallMinute(end, timeZone);
    // A clock fold can make the end's wall time equal to or earlier than its
    // start. Keep that real event visible; its printed times retain both offsets.
    const endMinute = Math.min(1440, wallEnd > startMinute ? wallEnd : startMinute + Math.max(1, (end - start) / 60_000));
    return { occurrence, startMinute, endMinute, continuesBefore: occurrence.startMs < boundary, continuesAfter: occurrence.endMs > nextBoundary, column: 0, columns: 1 };
  }).sort((a, b) => a.startMinute - b.startMinute || b.endMinute - a.endMinute || a.occurrence.occurrenceId.localeCompare(b.occurrence.occurrenceId));

  // Pack connected visual overlaps into equal-width lanes. A minimum 28-minute
  // footprint also prevents short meetings from covering each other's labels.
  let group: CalendarTimedSegment[] = [];
  let groupEnd = -1;
  let laneEnds: number[] = [];
  const finish = () => { for (const segment of group) segment.columns = laneEnds.length; };
  for (const segment of segments) {
    if (segment.startMinute >= groupEnd) { finish(); group = []; laneEnds = []; groupEnd = -1; }
    const visualEnd = Math.min(1440, Math.max(segment.endMinute, segment.startMinute + 28));
    const available = laneEnds.findIndex(end => end <= segment.startMinute);
    segment.column = available < 0 ? laneEnds.length : available;
    laneEnds[segment.column] = visualEnd;
    group.push(segment);
    groupEnd = Math.max(groupEnd, visualEnd);
  }
  finish();
  return segments;
}

/**
 * The minute a day or a week opens at: an hour before the current time where
 * today is shown, else an hour before the first event, or eight in the morning.
 */
export function openingMinute(occurrences: LocalCalendarOccurrence[], dates: string[], timeZone: string, nowMs: number): number {
  if (dates.includes(dateInTimeZone(nowMs, timeZone))) return Math.max(0, wallMinute(nowMs, timeZone) - 60);
  const starts = dates.flatMap(day => timedSegmentsForDate(occurrences, day, timeZone).filter(segment => !segment.continuesBefore).map(segment => segment.startMinute));
  return starts.length ? Math.max(0, Math.min(...starts) - 60) : 8 * 60;
}
