import { randomUUID } from 'node:crypto';

import { stripBidiControls } from '@sarv-in/mailguard/attachments';
import { findMeetingLink, isUserFacingError, UserFacingError } from '@sarvinbox/core';
import ICAL from 'ical.js';

import type { LocalCalendar, LocalCalendarEvent, LocalCalendarEventInput, SkippedCalendarEntry } from '../../src/types/local-calendar';
import { calendarFileWork, resolveCalendarZones } from '../../src/utils/calendar-file-zones';
import { conferenceTexts } from '../../src/utils/calendar-meeting-link';
import { ICAL_WEEKDAYS, icalDateText, readRecurrenceRule } from '../../src/utils/calendar-rule';
import { addLocalDays, CALENDAR_FILE_TOO_LARGE, dateInTimeZone, instantToWallClock, MAX_CALENDAR_FILE_BYTES, startOfLocalDate, validateTimeZone, wallClockToInstant } from '../../src/utils/local-calendar';
import { calendarTimeZone, knownCalendarTimeZone } from '../../src/utils/windows-time-zones';

import { MAX_REMINDER_MINUTES, validateEvent } from './local-calendar-model';
import { meetingsAt, type LocalCalendarExpansionBudget } from './local-calendar-recurrence';
import { calendarRefusal } from './local-calendar-refusals';

type Component = InstanceType<typeof ICAL.Component>;
type Property = InstanceType<typeof ICAL.Property>;
type Time = InstanceType<typeof ICAL.Time>;
export interface ImportedCalendarSeries { uid: string; event: LocalCalendarEvent; exceptions: LocalCalendarEvent[] }
const MAX_ICS_BYTES = 2 * 1024 * 1024;

function timeValue(value: unknown): Time {
  if (!(value instanceof ICAL.Time)) throw calendarRefusal('TIME_INVALID', 'The calendar contains an invalid date or time.');
  return value;
}

const dateText = (value: Time): string => icalDateText(value, calendarRefusal);

export function readLocalCalendarIcsTime(property: Property, value: Time, defaultZone: string): { ms: number; timeZone: string; date: string; allDay: boolean } {
  const date = dateText(value);
  const parameter = property.getParameter('tzid');
  if (Array.isArray(parameter)) throw calendarRefusal('TIME_INVALID', 'Multiple timezones are not supported.');
  const timeZone = value.isDate ? defaultZone : value.zone?.tzid === 'UTC' ? 'UTC' : typeof parameter === 'string' ? calendarTimeZone(parameter) : undefined;
  if (!timeZone) throw calendarRefusal('TIME_FLOATING', 'Floating event times are not supported. Include a timezone or use UTC.');
  validateTimeZone(timeZone);
  const wall = `${date}T${value.isDate ? '00:00' : `${String(value.hour).padStart(2, '0')}:${String(value.minute).padStart(2, '0')}`}`;
  if (value.second < 0 || value.second > 59) throw calendarRefusal('TIME_INVALID', 'Leap seconds are not supported.');
  return { ms: value.isDate ? startOfLocalDate(date, timeZone) : wallClockToInstant(wall, timeZone) + value.second * 1000, timeZone, date, allDay: value.isDate };
}

/**
 * The event's first alarm this app can give as well: a notice or a sound, whole
 * minutes before the start. Another kind (an email, a time of its own) is left
 * out: the event matters more than its alarm.
 */
function readReminder(component: Component): number | null {
  for (const alarm of component.getAllSubcomponents('valarm')) {
    const property = alarm.getFirstProperty('trigger');
    const trigger = property?.getFirstValue();
    if (!['DISPLAY', 'AUDIO'].includes(String(alarm.getFirstPropertyValue('action')).toUpperCase()) || !(trigger instanceof ICAL.Duration) || String(property?.getParameter('related')).toUpperCase() === 'END') continue;
    const minutes = -trigger.toSeconds() / 60;
    if (Number.isInteger(minutes) && minutes >= 0 && minutes <= MAX_REMINDER_MINUTES) return minutes || 0;
  }
  return null;
}

/** A text somebody else wrote. One that is too long is cut: that is no reason to miss the meeting. */
function receivedText(value: unknown, max: number): string {
  const text = String(value ?? '').trim();
  return text.length > max ? `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : text;
}

/** The same for a title, a place or a name, without the signs that turn text around: they make one thing read like another. */
export function receivedName(value: unknown, max: number): string { return receivedText(stripBidiControls(String(value ?? '')), max); }

function readEvent(component: Component, calendarId: string, now: number, defaultZone: string): LocalCalendarEvent {
  if (component.getAllProperties('dtstart').length !== 1 || component.getAllProperties('dtend').length > 1 || component.getAllProperties('duration').length > 1) throw calendarRefusal('TIME_INVALID', 'The calendar contains an invalid event time.');
  const startProperty = component.getFirstProperty('dtstart')!;
  const ownZone = component.getFirstPropertyValue('x-sarv-timezone');
  const start = readLocalCalendarIcsTime(startProperty, timeValue(startProperty.getFirstValue()), typeof ownZone === 'string' ? ownZone : defaultZone);
  let endMs: number;
  let endDate: string | undefined;
  const endProperty = component.getFirstProperty('dtend');
  const duration = component.getFirstPropertyValue('duration');
  if (endProperty && duration) throw calendarRefusal('TIME_INVALID', 'An event cannot contain both DTEND and DURATION.');
  if (endProperty) {
    const end = readLocalCalendarIcsTime(endProperty, timeValue(endProperty.getFirstValue()), start.timeZone);
    if (end.allDay !== start.allDay) throw calendarRefusal('TIME_INVALID', 'An event mixes all-day and timed dates.');
    endMs = end.ms; endDate = end.date;
  } else if (duration instanceof ICAL.Duration) {
    if (duration.isNegative || duration.toSeconds() <= 0) throw calendarRefusal('TIME_INVALID', 'Event duration must be positive.');
    const days = duration.weeks * 7 + duration.days;
    if (start.allDay) {
      if (duration.hours || duration.minutes || duration.seconds) throw calendarRefusal('TIME_INVALID', 'All-day duration must use whole days.');
      endDate = addLocalDays(start.date, days); endMs = startOfLocalDate(endDate, start.timeZone);
    } else endMs = wallClockToInstant(`${addLocalDays(start.date, days)}T${instantToWallClock(start.ms, start.timeZone).slice(11)}`, start.timeZone) + start.ms % 60_000 + (duration.hours * 3600 + duration.minutes * 60 + duration.seconds) * 1000;
  } else if (start.allDay) { endDate = addLocalDays(start.date, 1); endMs = startOfLocalDate(endDate, start.timeZone); }
  else throw calendarRefusal('TIME_INVALID', 'Timed events need an end time or duration.');
  const status = String(component.getFirstPropertyValue('status') ?? 'CONFIRMED').toLowerCase();
  const transparency = String(component.getFirstPropertyValue('transp') ?? 'OPAQUE');
  if (!['OPAQUE', 'TRANSPARENT'].includes(transparency)) throw new UserFacingError('Unsupported event transparency.');
  const reminderMinutes = readReminder(component);
  const meetingUrl = findMeetingLink(...conferenceTexts(component))?.url;
  const input: LocalCalendarEventInput = { calendarId, title: receivedName(component.getFirstPropertyValue('summary'), 300) || 'Untitled event', description: receivedText(component.getFirstPropertyValue('description'), 30_000), location: receivedName(component.getFirstPropertyValue('location'), 2000), startMs: start.ms, endMs, timeZone: typeof ownZone === 'string' ? validateTimeZone(ownZone) : start.timeZone, allDay: start.allDay, ...(start.allDay ? { startDate: start.date, endDate } : {}), busy: transparency !== 'TRANSPARENT', status: status as LocalCalendarEvent['status'], reminderMinutes, ...(meetingUrl ? { meetingUrl } : {}) };
  const base = validateEvent(input, randomUUID(), now);
  return validateEvent({ ...base, recurrence: readRecurrenceRule(component, base, calendarRefusal) }, base.id, now);
}

interface ReadContext { calendarId: string; now: number; timeZone: string; budget: LocalCalendarExpansionBudget }

function readCalendar(text: string, maxBytes: number, tooLarge: string): { root: Component; components: Component[] } {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > maxBytes || text.includes('\u0000')) throw new UserFacingError(tooLarge);
  let root: Component;
  try { root = new ICAL.Component(ICAL.parse(text)); } catch { throw new UserFacingError('This is not a valid iCalendar file.'); }
  if (root.name !== 'vcalendar') throw new UserFacingError('Import a VCALENDAR file.');
  if (root.getFirstPropertyValue('method') && root.getFirstPropertyValue('method') !== 'PUBLISH') throw new UserFacingError('Meeting requests and cancellations cannot be imported as calendars.');
  const components = root.getAllSubcomponents('vevent');
  if (components.length > 2000) throw new UserFacingError('Import a calendar with between 1 and 2000 events.');
  return { root, components };
}

function readUid(component: Component): string {
  const uid = component.getFirstPropertyValue('uid');
  if (typeof uid !== 'string' || !uid.trim() || uid.length > 500 || /[\r\n]/.test(uid) || uid.includes('\u0000') || component.getAllProperties('uid').length !== 1) throw new UserFacingError('Each event needs a valid unique UID.');
  return uid;
}

/** Everything a calendar says about one UID: the event or series, and the meetings of it that differ. All of it can be read, or it throws. */
function readSeries(uid: string, components: Component[], { calendarId, now, timeZone, budget }: ReadContext): ImportedCalendarSeries {
  const masters = components.filter(component => !component.hasProperty('recurrence-id'));
  if (masters.length > 1) throw new UserFacingError('The calendar contains duplicate event identifiers.');
  if (!masters.length) throw new UserFacingError('This is one changed meeting of a series that is not in the file.');
  const event = readEvent(masters[0]!, calendarId, now, timeZone);
  const leftOut = masters[0]!.getAllProperties('exdate').flatMap(property => property.getValues().map(value => readLocalCalendarIcsTime(property, timeValue(value), event.timeZone)));
  const changed = components.filter(component => component !== masters[0]).map(component => {
    const property = component.getFirstProperty('recurrence-id')!;
    if (!event.recurrence || property.getParameter('range') || component.hasProperty('rrule')) throw new UserFacingError('Unsupported recurrence exception.');
    return { component, start: readLocalCalendarIcsTime(property, timeValue(property.getFirstValue()), event.timeZone) };
  });
  const named = [...leftOut, ...changed.map(item => item.start)];
  const meetings = meetingsAt(event, named.map(start => start.ms), budget);
  if (named.some(start => start.allDay !== event.allDay || !meetings.has(start.ms))) throw new UserFacingError('A recurrence exception does not match its series.');
  const exceptions = changed.map(({ component, start }) => ({ ...readEvent(component, calendarId, now, timeZone), parentEventId: event.id, originalStartMs: start.ms }));
  const excluded = new Set(named.map(start => start.ms));
  if (new Set(exceptions.map(exception => exception.originalStartMs)).size !== exceptions.length) throw new UserFacingError('A recurrence exception does not match its series.');
  if (excluded.size) event.excludedStarts = [...excluded];
  return { uid, event, exceptions };
}

/** The zone the calendar as a whole is in. Only whole days are read in it, so a name we do not know costs nothing: the user's own then. */
function calendarZoneOf(root: Component, defaultZone: string): string {
  const zone = root.getFirstPropertyValue('x-wr-timezone');
  return (typeof zone === 'string' ? knownCalendarTimeZone(zone) : null) ?? validateTimeZone(defaultZone);
}

/** A calendar read whole or not at all, as a meeting invitation must be. Its zones are named ones: whoever builds the text has resolved the others. */
export function parseLocalCalendarIcs(text: string, calendarId: string, now: number, defaultZone = 'UTC', budget: LocalCalendarExpansionBudget = { remaining: 100_000 }): ImportedCalendarSeries[] {
  const { root, components } = readCalendar(text, MAX_ICS_BYTES, 'Import a calendar file smaller than 2 MB.');
  if (root.getAllSubcomponents().some(component => !['vevent', 'vtimezone'].includes(component.name))) throw new UserFacingError('This file contains unsupported calendar entries.');
  if (!components.length) throw new UserFacingError('Import a calendar with between 1 and 2000 events.');
  const context: ReadContext = { calendarId, now, timeZone: calendarZoneOf(root, defaultZone), budget };
  const groups = new Map<string, Component[]>();
  for (const component of components) { const uid = readUid(component); groups.set(uid, [...(groups.get(uid) ?? []), component]); }
  return [...groups].map(([uid, group]) => readSeries(uid, group, context));
}

/** Told apart for the user by its own title and date, and why it was left out. */
export function skippedCalendarEntry(component: Component, reason: string): SkippedCalendarEntry {
  const title = stripBidiControls(String(component.getFirstPropertyValue('summary') ?? '')).replace(/\s+/g, ' ').trim();
  let date: string | undefined;
  try { date = dateText(timeValue(component.getFirstPropertyValue('dtstart') ?? component.getFirstPropertyValue('due'))); } catch { /* It has no date we could show. */ }
  return { title: title.length > 120 ? `${title.slice(0, 119)}…` : title || 'Untitled event', ...(date ? { date } : {}), reason };
}

export const isCancelledEntry = (event: Component): boolean => String(event.getFirstPropertyValue('status') ?? '').toUpperCase() === 'CANCELLED';

/**
 * Takes the cancelled meetings out of a calendar file, and answers what they
 * were. A series cancelled whole goes with all its meetings; a single one
 * cancelled is taken off the series it belongs to, so it is not imported as if
 * it took place. A meeting that is `saved` already stays in: the file says that
 * it is off, and left out it would go on showing as taking place.
 */
function removeCancelled(calendar: Component, saved: ReadonlySet<string>): SkippedCalendarEntry[] {
  const skipped: SkippedCalendarEntry[] = [];
  const events = calendar.getAllSubcomponents('vevent').filter(event => !saved.has(String(event.getFirstPropertyValue('uid'))));
  const masters = new Map(events.filter(event => !event.hasProperty('recurrence-id')).map(event => [event.getFirstPropertyValue('uid'), event]));
  for (const event of events) {
    const master = masters.get(event.getFirstPropertyValue('uid'));
    const withSeries = !!master && isCancelledEntry(master);
    if (!withSeries && !isCancelledEntry(event)) continue;
    const which = event.getFirstProperty('recurrence-id');
    // "This and all later ones" is more than one date: the series is then left out as one we cannot read.
    if (which && master && !withSeries) {
      if (which.getParameter('range')) continue;
      const [, parameters, type, ...values] = which.toJSON() as [string, object, string, ...unknown[]];
      master.addProperty(new ICAL.Property(['exdate', parameters, type, ...values]));
    }
    if (!withSeries || event === master) skipped.push(skippedCalendarEntry(event, 'This meeting was cancelled.'));
    calendar.removeSubcomponent(event);
  }
  return skipped;
}

/**
 * A calendar file the user imports. Each series is read on its own: what can be
 * shown as it is meant is imported, and the rest is listed with its reason. A
 * series with one meeting we cannot read is left out whole, never imported with
 * a wrong date. A file that is no calendar at all still throws. `saved`: the
 * identifiers of the events the calendar has already.
 */
export function readCalendarFile(text: string, calendarId: string, now: number, defaultZone = 'UTC', saved: ReadonlySet<string> = new Set()): { series: ImportedCalendarSeries[]; skipped: SkippedCalendarEntry[] } {
  const { root } = readCalendar(text, MAX_CALENDAR_FILE_BYTES, CALENDAR_FILE_TOO_LARGE);
  const skipped = removeCancelled(root, saved);
  resolveCalendarZones(root, defaultZone, calendarFileWork());
  const context: ReadContext = { calendarId, now, timeZone: calendarZoneOf(root, defaultZone), budget: { remaining: 400_000 } };
  // The zone's own sentence is for somebody choosing one in the form.
  const why = (error: unknown) => !isUserFacingError(error) ? 'This event could not be read.' : error.code === 'TIME_ZONE_UNKNOWN' ? 'Its time zone is unknown.' : error.message;
  const groups = new Map<string, Component[]>();
  for (const component of root.getAllSubcomponents('vevent')) {
    try { const uid = readUid(component); groups.set(uid, [...(groups.get(uid) ?? []), component]); }
    catch (error) { skipped.push(skippedCalendarEntry(component, why(error))); }
  }
  const series: ImportedCalendarSeries[] = [];
  for (const [uid, group] of groups) {
    try { series.push(readSeries(uid, group, context)); }
    catch (error) { skipped.push(skippedCalendarEntry(group.find(component => !component.hasProperty('recurrence-id')) ?? group[0]!, why(error))); }
  }
  for (const component of root.getAllSubcomponents()) {
    if (component.name === 'vtodo' || component.name === 'vjournal') skipped.push(skippedCalendarEntry(component, component.name === 'vtodo' ? 'Tasks cannot be imported, only events.' : 'Notes cannot be imported, only events.'));
  }
  if (!series.length && !skipped.length) throw new UserFacingError('There are no events in this calendar file.');
  return { series, skipped };
}

function escapeText(value: string): string { return value.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/;/g, '\\;').replace(/,/g, '\\,'); }
function utc(ms: number): string { return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z'); }
function compactDate(date: string): string { return date.replace(/-/g, ''); }
function timed(ms: number, timeZone: string): string {
  return instantToWallClock(ms, timeZone).replace(/[-:]/g, '') + String(new Date(ms).getUTCSeconds()).padStart(2, '0');
}
function dateProperty(name: string, ms: number, event: LocalCalendarEvent, date?: string): string {
  if (event.allDay) return `${name};VALUE=DATE:${compactDate(date ?? dateInTimeZone(ms, event.timeZone))}`;
  // Exact UTC instants preserve the later repeated hour. Only a recurring start
  // needs wall time so later occurrences continue to follow its IANA timezone.
  return event.timeZone === 'UTC' || !event.recurrence || name !== 'DTSTART' ? `${name}:${utc(ms)}` : `${name};TZID=${event.timeZone}:${timed(ms, event.timeZone)}`;
}

/** Fold by UTF-8 octets rather than JS characters, so non-ASCII titles survive. */
function fold(line: string): string {
  const lines: string[] = [];
  let current = '';
  let length = 0;
  for (const character of line) {
    const bytes = Buffer.byteLength(character, 'utf8');
    if (length + bytes > 75) { lines.push(current); current = ' '; length = 1; }
    current += character; length += bytes;
  }
  lines.push(current);
  return lines.join('\r\n');
}

export function exportLocalCalendarIcs(calendar: LocalCalendar, rows: Array<{ event: LocalCalendarEvent; uid: string }>, now: number): string {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Sarv//Inbox Local Calendar//EN', 'CALSCALE:GREGORIAN', `X-WR-CALNAME:${escapeText(calendar.name)}`];
  const masters = new Map(rows.filter(row => !row.event.parentEventId).map(row => [row.event.id, row]));
  for (const row of rows.sort((a, b) => a.event.startMs - b.event.startMs || a.event.id.localeCompare(b.event.id))) {
    const event = row.event;
    if (!event.allDay && event.recurrence && wallClockToInstant(instantToWallClock(event.startMs, event.timeZone), event.timeZone) + event.startMs % 60_000 !== event.startMs) throw new UserFacingError('A recurring series starting in the later repeated DST hour cannot be exported without changing its recurrence. Move its start outside that repeated hour, or export individual events.');
    const parent = event.parentEventId ? masters.get(event.parentEventId) : undefined;
    if (event.parentEventId && !parent) throw new UserFacingError('Cannot export an orphan calendar exception.');
    lines.push('BEGIN:VEVENT', `UID:${escapeText(parent?.uid ?? row.uid)}`, `DTSTAMP:${utc(now)}`, `LAST-MODIFIED:${utc(event.updatedAt)}`, `SUMMARY:${escapeText(event.title)}`, `DESCRIPTION:${escapeText(event.description)}`, `LOCATION:${escapeText(event.location)}`, `STATUS:${event.status.toUpperCase()}`, `TRANSP:${event.busy ? 'OPAQUE' : 'TRANSPARENT'}`, `X-SARV-TIMEZONE:${event.timeZone}`,
      dateProperty('DTSTART', event.startMs, event, event.startDate), dateProperty('DTEND', event.endMs, event, event.endDate));
    if (parent) lines.push(dateProperty('RECURRENCE-ID', event.originalStartMs!, parent.event));
    if (event.recurrence) {
      const rule = event.recurrence;
      const parts = [`FREQ=${rule.frequency.toUpperCase()}`, `INTERVAL=${rule.interval}`];
      if (rule.count !== undefined) parts.push(`COUNT=${rule.count}`);
      if (rule.until) parts.push(`UNTIL=${event.allDay ? compactDate(rule.until) : utc(startOfLocalDate(addLocalDays(rule.until, 1), event.timeZone) - 1000)}`);
      if (rule.weekDays) parts.push(`BYDAY=${rule.weekDays.map(day => ICAL_WEEKDAYS[day]).join(',')}`);
      if (rule.weekStart !== undefined) parts.push(`WKST=${ICAL_WEEKDAYS[rule.weekStart]}`);
      lines.push(`RRULE:${parts.join(';')}`);
      // Overrides already suppress their original start via RECURRENCE-ID.
      const overridden = new Set(rows.filter(value => value.event.parentEventId === event.id).map(value => value.event.originalStartMs));
      for (const start of event.excludedStarts ?? []) if (!overridden.has(start)) lines.push(dateProperty('EXDATE', start, event));
    }
    if (event.meetingUrl) lines.push(`URL:${event.meetingUrl}`);
    if (event.reminderMinutes !== null) lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${escapeText(event.title)}`, `TRIGGER:${event.reminderMinutes ? `-PT${event.reminderMinutes}M` : 'PT0M'}`, 'END:VALARM');
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  const text = `${lines.map(fold).join('\r\n')}\r\n`;
  if (Buffer.byteLength(text, 'utf8') > MAX_ICS_BYTES) throw new UserFacingError('This calendar is too large to export in one file.');
  return text;
}
