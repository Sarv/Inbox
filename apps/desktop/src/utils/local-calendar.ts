/** Calendar date arithmetic is performed in wall time, never the machine's timezone. */
// Core's own entry point for the class, not the barrel: this file runs in the
// renderer (which aliases it to the source) and in main (which resolves it
// through core's package exports). Its brand (`Symbol.for`) is recognised
// across the copies that makes.
import { UserFacingError } from '@sarvinbox/core/user-facing-error';

import { clockTime, formatDateTime } from './clock';
import { currentTimeZoneName } from './time-zone-names';

export { clockTime, dateRange } from './clock';

/**
 * The code on the error for a wall-clock time that a clock change skips. Code
 * that steps over such times branches on it, never on the sentence.
 *
 * Every error this file throws is a fixed sentence for the person choosing a
 * date or a time (a `UserFacingError`, shown as it is, CASA 6.2.1).
 */
export const NONEXISTENT_LOCAL_TIME = 'LOCAL_TIME_NONEXISTENT';

/** Whether `error` is the one {@link wallClockToInstant} throws for a skipped time. */
export function isNonexistentLocalTimeError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === NONEXISTENT_LOCAL_TIME;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const validZones = new Set<string>();
const dailyOffsets = new Map<string, number[]>();
const dayBoundaries = new Map<string, number>();

/** The largest calendar file that can be imported: chosen in the calendar, opened from the system, or pasted. */
export const MAX_CALENDAR_FILE_BYTES = 1_048_576;
export const CALENDAR_FILE_TOO_LARGE = 'Choose an .ics file smaller than 1 MB.';

/** The code of a refused change to a series that would lose meetings the user changed one by one. */
export const CHANGED_MEETINGS_LOST = 'CHANGED_MEETINGS_LOST';

/** How long a reminder can be put off. */
export const SNOOZE_MINUTES: readonly number[] = [5, 15];

/** The reminder a new event starts with until the user chooses another one. */
export const DEFAULT_REMINDER_MINUTES = 10;

/** The user's default reminder in minutes, or null when they chose None. */
export function defaultReminderMinutes(preferences: { defaultReminderMinutes?: number | null }): number | null {
  return preferences.defaultReminderMinutes === undefined ? DEFAULT_REMINDER_MINUTES : preferences.defaultReminderMinutes;
}

export function validateTimeZone(timeZone: string): string {
  if (typeof timeZone !== 'string' || timeZone.length > 100) throw new UserFacingError('Choose a valid timezone.');
  if (validZones.has(timeZone)) return timeZone;
  try { new Intl.DateTimeFormat('en-GB', { timeZone }).format(0); } catch { throw new UserFacingError('This time zone is not known. Choose another one.', { code: 'TIME_ZONE_UNKNOWN' }); }
  validZones.add(timeZone);
  return timeZone;
}

function formatter(timeZone: string): Intl.DateTimeFormat {
  let value = formatters.get(timeZone);
  if (!value) {
    validateTimeZone(timeZone);
    value = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formatters.set(timeZone, value);
  }
  return value;
}

export function validLocalDate(date: string): boolean {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

export function instantToWallClock(ms: number, timeZone: string): string {
  if (!Number.isFinite(ms)) throw new UserFacingError('Invalid event time.');
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(ms).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function dateInTimeZone(ms: number, timeZone: string): string {
  return instantToWallClock(ms, timeZone).slice(0, 10);
}

/** Earliest real boundary of a local date; a skipped date has the next day's boundary. */
export function startOfLocalDate(date: string, timeZone: string): number {
  if (!validLocalDate(date)) throw new UserFacingError('Invalid calendar date.');
  validateTimeZone(timeZone);
  const cacheKey = `${timeZone}:${date}`;
  const cached = dayBoundaries.get(cacheKey);
  if (cached !== undefined) return cached;
  // Unlike a manually typed event time, a date boundary may legitimately be 01:00.
  for (let minute = 0; minute < 3 * 1440; minute++) {
    const candidateDate = addLocalDays(date, Math.floor(minute / 1440));
    const time = `${String(Math.floor(minute % 1440 / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
    try {
      let high = wallClockToInstant(`${candidateDate}T${time}`, timeZone);
      let low = high - 60_000;
      // Refine a historic sub-minute transition without rounding away the beginning of the day.
      while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);
        if (dateInTimeZone(middle, timeZone) >= date) high = middle; else low = middle;
      }
      if (dayBoundaries.size >= 2048) dayBoundaries.clear();
      dayBoundaries.set(cacheKey, high);
      return high;
    } catch (error) {
      if (!isNonexistentLocalTimeError(error)) throw error;
    }
  }
  throw new UserFacingError('This local date has no supported timezone boundary.');
}

/** Ambiguous fall-back times use the earlier occurrence. Nonexistent spring times are rejected. */
export function wallClockToInstant(text: string, timeZone: string): number {
  validateTimeZone(timeZone);
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(text) || !validLocalDate(text.slice(0, 10))) throw new UserFacingError('Enter a valid date and time.');
  const hour = Number(text.slice(11, 13));
  const minute = Number(text.slice(14, 16));
  if (hour > 23 || minute > 59) throw new UserFacingError('Enter a valid date and time.');
  const target = Date.parse(`${text}:00Z`);
  const cacheKey = `${timeZone}:${text.slice(0, 10)}`;
  let offsets = dailyOffsets.get(cacheKey);
  if (!offsets) {
    const found = new Set<number>();
    // Probe around the entire local date so the cache also covers either DST fold.
    const midnight = Date.parse(`${text.slice(0, 10)}T00:00:00Z`);
    for (let delta = -36; delta <= 60; delta += 6) {
      const probe = midnight + delta * 3_600_000;
      found.add(Date.parse(`${instantToWallClock(probe, timeZone)}:00Z`) - probe);
    }
    offsets = [...found];
    if (dailyOffsets.size >= 2048) dailyOffsets.clear();
    dailyOffsets.set(cacheKey, offsets);
  }
  const candidates = offsets.map(offset => target - offset).filter(value => instantToWallClock(value, timeZone) === text).sort((a, b) => a - b);
  // `timeZone` passed validateTimeZone: one of the runtime's own zone names, not free text.
  if (candidates.length === 0) {
    throw new UserFacingError(`That local time does not exist in ${timeZone} because the clocks change. Choose another time.`, { code: NONEXISTENT_LOCAL_TIME });
  }
  return candidates[0]!;
}

export function addLocalDays(date: string, days: number): string {
  if (!validLocalDate(date) || !Number.isInteger(days)) throw new UserFacingError('Invalid calendar date.');
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function localDateDifference(start: string, end: string): number {
  if (!validLocalDate(start) || !validLocalDate(end)) throw new UserFacingError('Invalid calendar date.');
  return (Date.parse(`${end}T00:00Z`) - Date.parse(`${start}T00:00Z`)) / 86_400_000;
}

export function localWeekDay(date: string): number {
  if (!validLocalDate(date)) throw new UserFacingError('Invalid calendar date.');
  return new Date(`${date}T00:00Z`).getUTCDay();
}

/** UTC under any of its names (Etc/UTC, GMT, Zulu). Not London in winter: that is somebody's clock. */
const isUtc = (timeZone: string): boolean => new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone === 'UTC';

/**
 * The same instant on another zone's clock, for a line such as "Organizer time:
 * 10:30 Europe/Vilnius", or null when both clocks read the same. The clocks are
 * compared, not the names: Asia/Calcutta and Asia/Kolkata are one zone. Null for
 * UTC too: most calendars write their invitations in it, wherever the organizer
 * is. The weekday is named only when the date differs too.
 */
export function timeInOtherZone(ms: number, timeZone: string, ownZone: string): string | null {
  const theirs = instantToWallClock(ms, timeZone);
  const own = instantToWallClock(ms, ownZone);
  if (theirs === own || isUtc(timeZone)) return null;
  const weekday = theirs.slice(0, 10) === own.slice(0, 10) ? '' : `${formatDateTime(ms, { timeZone, weekday: 'short' })} `;
  return `${weekday}${clockTime(ms, timeZone)} ${currentTimeZoneName(timeZone)}`;
}
