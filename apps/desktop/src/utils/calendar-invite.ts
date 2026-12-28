// Renderer-side iCalendar (.ics) parsing + display formatting for the calendar
// invite banner. Parsing lives here (not in @sarvinbox/core) because it depends
// on `ical.js`, a browser-bundled dependency the Node main process never needs —
// the main process only CAPTURES the raw ICS text. The shared safety guard and
// the CalendarInvite type come from core so both sides agree on one definition.

import { stripBidiControls } from '@sarv-in/mailguard/attachments';
import type { CalendarInvite as CoreCalendarInvite } from '@sarvinbox/core';
import { findMeetingLink, type MeetingLink } from '@sarvinbox/core/meeting-link';
import {
  differenceInCalendarDays,
  format,
  isSameDay,
  isSameYear,
  isToday,
  isTomorrow,
} from 'date-fns';
import ICAL from 'ical.js';

import type { LocalCalendarRecurrence } from '../types/local-calendar';

import { resolveCalendarZones } from './calendar-file-zones';
import { conferenceTexts } from './calendar-meeting-link';
import { readRecurrenceRule } from './calendar-rule';
import { clockTime, dateRange, wallClockToInstant } from './local-calendar';
import { knownCalendarTimeZone } from './windows-time-zones';

export interface CalendarInvite extends Omit<CoreCalendarInvite, 'startMs'> {
  /** The absolute instant, or null when the invitation's time zone is unknown: then any time shown would be a guess. */
  startMs: number | null;
  /** The link that joins it online, when the invitation has one of a known meeting service. */
  meeting?: MeetingLink;
  /** How the meeting repeats, and the zone its days are meant in. Null: it does, in a way that cannot be said here. Absent: it does not. */
  repeats?: { rule: LocalCalendarRecurrence; timeZone: string } | null;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// NOTE: this mirrors `sanitizeIcsText` / `MAX_ICS_CHARS` in
// packages/core/src/utils/calendar.ts. It is deliberately inlined rather than
// imported: the renderer may only import TYPES from `@sarvinbox/core` (every
// other renderer file does the same) — importing a runtime VALUE pulls in the
// core barrel, which transitively loads Node-only modules (mailparser →
// `stream`) that cannot run in the browser and blank the renderer. Keep the two
// copies in sync; the logic is a trivial, pure guard.
const MAX_ICS_CHARS = 256 * 1024;

function guardIcs(text: string | null | undefined): string | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_ICS_CHARS) return null;
  if (!/BEGIN:VCALENDAR/i.test(trimmed)) return null;
  return trimmed;
}

type Time = InstanceType<typeof ICAL.Time>;

/**
 * The instant of a time in a zone, or null for a zone nobody can place. Read as
 * a local time, which is what ical.js does with a TZID that comes without its
 * rules, a meeting at 10:00 in New York would show 10:00 here too.
 */
function instantOf(property: InstanceType<typeof ICAL.Property>, time: Time): number | null {
  const tzid = property.getParameter('tzid');
  if (time.isDate || typeof tzid !== 'string' || time.zone === ICAL.Timezone.utcTimezone) return time.toJSDate().getTime();
  const zone = knownCalendarTimeZone(tzid);
  if (!zone) return null;
  const wall = `${String(time.year).padStart(4, '0')}-${String(time.month).padStart(2, '0')}-${String(time.day).padStart(2, '0')}T${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}`;
  try { return wallClockToInstant(wall, zone); } catch { return null; }
}

/** The zone a time is written in. A date or a time without one is read on the user's own clock, and one nobody can place is, too. */
function zoneOf(property: InstanceType<typeof ICAL.Property>, time: Time, ownZone: string): string {
  if (time.isDate) return ownZone;
  if (time.zone === ICAL.Timezone.utcTimezone) return 'UTC';
  const tzid = property.getParameter('tzid');
  return (typeof tzid === 'string' && knownCalendarTimeZone(tzid)) || ownZone;
}

/** How the event repeats; null when it does in a way nobody can put into words here, undefined when it does not. */
function repeatsOf(vevent: InstanceType<typeof ICAL.Component>, startMs: number | null, timeZone: string, allDay: boolean): CalendarInvite['repeats'] {
  if (!vevent.hasProperty('rrule') && !vevent.hasProperty('rdate')) return undefined;
  // Its days are those of its own zone: without one, no day can be named.
  if (startMs === null) return null;
  try {
    const rule = readRecurrenceRule(vevent, { startMs, timeZone, allDay }, (_code, message) => new Error(message));
    return rule ? { rule, timeZone } : null;
  } catch { return null; }
}

/** Trim + length-cap a free-text field so it is safe/compact to render. Without the signs that turn text around: "gpj.exe" could read "exe.jpg". */
const cap = (value: unknown, max: number): string | null => {
  if (value == null) return null;
  const text = stripBidiControls(String(value)).trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/**
 * Parse raw iCalendar text into a structured, render-safe {@link CalendarInvite}.
 * Returns null when the text is absent, fails the shared safety guard, has no
 * VEVENT, or cannot be parsed. NEVER throws — a malformed invite simply yields
 * no banner rather than breaking the detail view. The parser executes nothing;
 * ICS is inert plain text and every field is length-capped for rendering.
 */
export function parseCalendarInvite(icsText: string | null | undefined): CalendarInvite | null {
  const ics = guardIcs(icsText);
  if (!ics) return null;

  try {
    const jcal = ICAL.parse(ics);
    const comp = new ICAL.Component(jcal);
    const vevent = comp.getFirstSubcomponent('vevent');
    if (!vevent) return null;
    const ownZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    resolveCalendarZones(comp, ownZone);

    const event = new ICAL.Event(vevent);

    const startDate = event.startDate;
    if (!startDate) return null;
    const startProperty = vevent.getFirstProperty('dtstart')!;
    const startMs = instantOf(startProperty, startDate);
    if (startMs !== null && !Number.isFinite(startMs)) return null;

    // Without a DTEND it is the start plus the duration, on the start's clock.
    const endDate = event.endDate;
    const endMsRaw = endDate && startMs !== null ? instantOf(vevent.getFirstProperty('dtend') ?? startProperty, endDate) : null;
    const endMs = endMsRaw != null && Number.isFinite(endMsRaw) ? endMsRaw : null;

    // Organizer: prefer the CN display name, else the bare mailto address.
    let organizer: string | null = null;
    const orgProp = vevent.getFirstProperty('organizer');
    if (orgProp) {
      const cn = orgProp.getParameter('cn');
      if (typeof cn === 'string' && cn.trim()) {
        organizer = cap(cn, 200);
      } else {
        const val = orgProp.getFirstValue();
        organizer = cap(String(val ?? '').replace(/^mailto:/i, ''), 200);
      }
    }

    const method = comp.getFirstPropertyValue('method');
    const status = vevent.getFirstPropertyValue('status');
    const meeting = findMeetingLink(event.location, event.description, ...conferenceTexts(vevent));
    const repeats = repeatsOf(vevent, startMs, zoneOf(startProperty, startDate, ownZone), Boolean(startDate.isDate));

    return {
      summary: cap(event.summary, 300),
      startMs,
      endMs,
      isAllDay: Boolean(startDate.isDate),
      location: cap(event.location, 300),
      organizer,
      attendeeCount: vevent.getAllProperties('attendee').length,
      method: cap(method, 40),
      status: cap(status, 40),
      ...(meeting ? { meeting } : {}),
      ...(repeats === undefined ? {} : { repeats }),
    };
  } catch {
    // Malformed ICS → no card. Deliberately swallowed; never surface to the UI.
    return null;
  }
}

/** True when the invite (or its parsed status) marks the event cancelled. */
export function isInviteCancelled(invite: CalendarInvite): boolean {
  return (
    invite.method?.toUpperCase() === 'CANCEL' || invite.status?.toUpperCase() === 'CANCELLED'
  );
}

/**
 * Human day label relative to now, matching the compact style Gmail uses:
 * "Today" / "Tomorrow" / a weekday within the coming week / else a dated label.
 */
function dayLabel(date: Date, now: Date): string {
  if (isToday(date)) return 'Today';
  if (isTomorrow(date)) return 'Tomorrow';
  const days = differenceInCalendarDays(date, now);
  if (days > 1 && days < 7) return format(date, 'EEEE');
  return isSameYear(date, now) ? format(date, 'EEE, MMM d') : format(date, 'EEE, MMM d, yyyy');
}

/**
 * Format an event's time range in the VIEWER's local timezone (the absolute
 * instants already encode the origin timezone), e.g. "Tomorrow · 3:00 – 4:00 PM".
 * All-day events show only the day(s); the ICS all-day DTEND is exclusive, so the
 * inclusive last day is DTEND minus one day.
 */
export function formatEventRange(
  startMs: number,
  endMs: number | null,
  isAllDay: boolean,
  now: Date = new Date(),
  allDayTimeZone?: string,
): string {
  const start = new Date(startMs);
  const end = endMs != null ? new Date(endMs) : null;

  if (isAllDay) {
    if (allDayTimeZone) {
      const formatter = new Intl.DateTimeFormat(undefined, { timeZone: allDayTimeZone, weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
      const first = formatter.format(start);
      const last = formatter.format(new Date(end && end.getTime() > startMs ? end.getTime() - 1 : startMs));
      return first === last ? `${first} · All day` : `${first} – ${last} · All day`;
    }
    if (!end || differenceInCalendarDays(end, start) <= 1) return dayLabel(start, now);
    const lastDay = new Date(end.getTime() - MS_PER_DAY); // DTEND is exclusive
    return `${dayLabel(start, now)} – ${dayLabel(lastDay, now)}`;
  }

  // The times as the calendar writes them; the thin spaces of some languages become ordinary ones.
  const plain = (text: string) => text.replace(/\s/g, ' ');
  if (!end || !(end > start)) return plain(`${dayLabel(start, now)} · ${clockTime(startMs)}`);
  // "3:00 – 4:00 PM", not "3:00 PM – 4:00 PM".
  if (isSameDay(start, end)) return plain(`${dayLabel(start, now)} · ${dateRange(startMs, end.getTime())}`);
  // Spans multiple days.
  return plain(`${dayLabel(start, now)} ${clockTime(startMs)} – ${dayLabel(end, now)} ${clockTime(end.getTime())}`);
}
