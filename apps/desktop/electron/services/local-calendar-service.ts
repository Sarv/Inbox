import { randomUUID } from 'node:crypto';

import { UserFacingError } from '@sarvinbox/core';
import type Database from 'better-sqlite3';

import type { LocalCalendar, LocalCalendarAvailability, LocalCalendarAvailabilityRequest, LocalCalendarEvent, LocalCalendarEventInput, LocalCalendarImportResult, LocalCalendarOccurrence, LocalCalendarPreferences, LocalCalendarRange, LocalCalendarSnapshot } from '../../src/types/local-calendar';
import { addLocalDays, CHANGED_MEETINGS_LOST, dateInTimeZone, instantToWallClock, localDateDifference, localWeekDay, startOfLocalDate, validateTimeZone, wallClockToInstant, isNonexistentLocalTimeError, SNOOZE_MINUTES } from '../../src/utils/local-calendar';
import { spreadOver } from '../utils/spread-over';

import { getCoreDb } from './core-db';
import { exportLocalCalendarIcs, readCalendarFile, type ImportedCalendarSeries } from './local-calendar-ics';
import { boundedInteger, DAY_MS, defaultPreferences, MAX_CHANGED_MEETINGS, MAX_OCCURRENCES, MAX_RANGE_DAYS, MAX_REMINDER_MINUTES, textValue, validateEvent, validatePreferences, validateRange } from './local-calendar-model';
import { expandLocalEvent, meetingsAt, meetingsWithin, type LocalCalendarExpansionBudget } from './local-calendar-recurrence';
import { calendarRefusal } from './local-calendar-refusals';

type DatabaseSource = Database.Database | (() => Database.Database);
type EventRow = { id: string; data: string; uid: string };
export interface LocalCalendarReminder { id: string; eventId: string; occurrenceId: string; title: string; startMs: number; timeZone: string; allDay?: boolean;
  /** The event came from a mail invitation, so its own time zone is the organizer's. */
  invited?: boolean;
  /** Not the moment it was set for: it was missed then, or snoozed. */
  late?: boolean }

/** A reminder this young is shown whatever kept it. */
const RECENT_MS = 30 * 60_000;
/** Checks run every half minute, so an older one was missed. */
const LATE_MS = 2 * 60_000;
const SNOOZE_PREFIX = 'snooze:';

type PersonalFields = Pick<LocalCalendarEvent, 'reminderMinutes' | 'busy' | 'privateNotes'>;
/** What the user decides about a meeting somebody else organizes. */
export function personalFields(event: PersonalFields): PersonalFields {
  return { reminderMinutes: event.reminderMinutes, busy: event.busy, privateNotes: event.privateNotes };
}

/** One meeting of a series as an event of its own, everything but its time as the series has it. */
function singleOccurrence(series: LocalCalendarEvent, occurrence: LocalCalendarOccurrence): LocalCalendarEventInput {
  return { ...series, recurrence: undefined, startMs: occurrence.startMs, endMs: occurrence.endMs,
    ...(series.allDay ? { startDate: dateInTimeZone(occurrence.startMs, series.timeZone), endDate: dateInTimeZone(occurrence.endMs, series.timeZone) } : {}) };
}

/**
 * The meetings of the updated series that those at `starts` became, by their
 * old start: the same instant, or, when the organizer moved the whole series to
 * another hour, the one on the same date, or `shift` days from it for a series
 * moved to other days. None for a day the series no longer meets on.
 */
function sameOccurrences(previous: LocalCalendarEvent, series: LocalCalendarEvent, starts: readonly number[], budget?: LocalCalendarExpansionBudget, shift = 0): Map<number, LocalCalendarOccurrence> {
  const days = new Map(starts.map(startMs => {
    const date = addLocalDays(dateInTimeZone(startMs, previous.timeZone), shift);
    return [startMs, { startMs: startOfLocalDate(date, series.timeZone), endMs: startOfLocalDate(addLocalDays(date, 1), series.timeZone) }];
  }));
  const instants = starts.map(startMs => ({ startMs, endMs: startMs + 1 }));
  // A date the clocks skip has no length and no meeting.
  const meetings = meetingsWithin(series, [...instants, ...[...days.values()].filter(day => day.endMs > day.startMs)], budget);
  const byStart = new Map(meetings.map(meeting => [meeting.startMs, meeting]));
  return new Map(starts.flatMap(startMs => {
    const day = days.get(startMs)!;
    const match = (shift ? undefined : byStart.get(startMs)) ?? meetings.find(value => value.startMs >= day.startMs && value.startMs < day.endMs);
    return match ? [[startMs, match] as const] : [];
  }));
}

const withoutEnd = (series: LocalCalendarEvent): LocalCalendarEvent => ({ ...series, recurrence: { ...series.recurrence!, until: undefined, count: undefined } });

/** What a series' schedule is made of. The day a weekly rule leaves out is the day it starts on. */
const scheduleOf = (event: LocalCalendarEvent): string => JSON.stringify([event.startMs, event.timeZone, event.allDay,
  event.recurrence && { ...event.recurrence, ...(event.recurrence.frequency === 'weekly' ? { weekDays: event.recurrence.weekDays ?? [localWeekDay(dateInTimeZone(event.startMs, event.timeZone))] } : {}) }]);

/**
 * The meetings of `next` that those of `previous` became, when the user gave
 * the series another schedule. One that starts on a day the old one met on (or
 * the other way round) was cut short, prolonged or given another hour: its
 * meetings keep their dates. Any other new start moved the whole series by that
 * many days. `ended`: those the new series no longer reaches. `unmatched`: those
 * on a day it does not meet on.
 */
function movedOccurrences(previous: LocalCalendarEvent, next: LocalCalendarEvent, starts: readonly number[]): { now: Map<number, LocalCalendarOccurrence>; ended: Set<number> } {
  const [oldDate, newDate] = [previous, next].map(series => dateInTimeZone(series.startMs, series.timeZone)) as [string, string];
  const days = localDateDifference(oldDate, newDate);
  const meetsOn = (series: LocalCalendarEvent, start: LocalCalendarEvent) => sameOccurrences(start, withoutEnd(series), [start.startMs]).size > 0;
  const sameDates = previous.startMs !== next.startMs && (days >= 0 ? meetsOn(previous, next) : meetsOn(next, previous));
  const shift = sameDates ? 0 : days;
  const now = sameOccurrences(previous, next, starts, undefined, shift);
  const open = sameOccurrences(previous, withoutEnd(next), starts.filter(start => !now.has(start)), undefined, shift);
  return { now, ended: new Set(starts.filter(start => open.has(start) || addLocalDays(dateInTimeZone(start, previous.timeZone), shift) < newDate)) };
}

/** A meeting kept apart from its series, after the series moved: at the series' time if it was there before, else where the user put it. */
function movedSingle(single: LocalCalendarEvent, previous: LocalCalendarEvent, next: LocalCalendarEvent, occurrence: LocalCalendarOccurrence, now: number): LocalCalendarEvent {
  let times: Partial<LocalCalendarEvent> = {};
  if (single.startMs === single.originalStartMs && single.allDay === previous.allDay && single.timeZone === previous.timeZone) {
    const { startMs, endMs, startDate, endDate, timeZone, allDay } = singleOccurrence(next, occurrence);
    times = { startMs, endMs, startDate, endDate, timeZone, allDay };
    // It keeps a length of its own.
    if (!allDay && !single.allDay && single.endMs - single.startMs !== previous.endMs - previous.startMs) times.endMs = startMs + single.endMs - single.startMs;
    if (allDay && single.allDay && localDateDifference(single.startDate!, single.endDate!) !== localDateDifference(previous.startDate!, previous.endDate!)) {
      times.endDate = addLocalDays(startDate!, localDateDifference(single.startDate!, single.endDate!)); times.endMs = startOfLocalDate(times.endDate, timeZone);
    }
  }
  return { ...validateEvent({ ...single, ...times, calendarId: next.calendarId }, single.id, now), parentEventId: next.id, originalStartMs: occurrence.startMs };
}

/**
 * What a file has about an event, with the private notes `saved` has on it. No
 * calendar file carries those: an export leaves them out, so it can be given
 * to somebody else, and importing it again must not wipe them.
 */
function withSavedNotes(item: ImportedCalendarSeries, saved: LocalCalendarEvent[], budget: LocalCalendarExpansionBudget): Pick<ImportedCalendarSeries, 'event' | 'exceptions'> {
  const noted = (event: LocalCalendarEvent, privateNotes: string | undefined) => privateNotes ? { ...event, privateNotes } : event;
  const notes = saved.find(event => !event.parentEventId)?.privateNotes;
  const singles = new Map(saved.filter(event => event.parentEventId).map(event => [event.originalStartMs!, event]));
  const event = noted(item.event, notes);
  const exceptions = item.exceptions.map(exception => noted(exception, singles.has(exception.originalStartMs!) ? singles.get(exception.originalStartMs!)!.privateNotes : notes));
  // A note on one meeting that the file has like all the others: that one stays apart, to keep it.
  const gone = new Set(item.event.excludedStarts);
  const alone = [...singles.values()].filter(single => single.privateNotes && single.privateNotes !== notes && !gone.has(single.originalStartMs!));
  const starts = new Map(alone.map(single => [single.originalStartMs!, single]));
  for (const meeting of meetingsWithin(event, [...starts.keys()].map(startMs => ({ startMs, endMs: startMs + 1 })), budget)) {
    const single = starts.get(meeting.startMs);
    if (!single || !starts.delete(meeting.startMs)) continue;
    exceptions.push({ ...validateEvent({ ...singleOccurrence(event, meeting), privateNotes: single.privateNotes }, single.id, event.updatedAt), parentEventId: event.id, originalStartMs: meeting.startMs });
    gone.add(meeting.startMs);
  }
  return { event: gone.size ? { ...event, excludedStarts: [...gone] } : event, exceptions };
}

/** App-level local data uses the encrypted core DB and never requires a mailbox. */
export class LocalCalendarService {
  private initialized: Database.Database | undefined;

  constructor(private readonly source: DatabaseSource = getCoreDb, private readonly clock: () => number = Date.now) {}

  private database(): Database.Database {
    const db = typeof this.source === 'function' ? this.source() : this.source;
    if (this.initialized === db) return db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS local_calendars (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS local_calendar_events (id TEXT PRIMARY KEY, calendar_id TEXT NOT NULL, parent_id TEXT, original_start INTEGER, uid TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS local_calendar_events_calendar ON local_calendar_events(calendar_id);
      CREATE INDEX IF NOT EXISTS local_calendar_events_parent ON local_calendar_events(parent_id);
      CREATE TABLE IF NOT EXISTS local_calendar_preferences (id INTEGER PRIMARY KEY CHECK(id = 1), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS local_calendar_reminders (id TEXT PRIMARY KEY, delivered_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS local_calendar_snoozes (occurrence_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, due_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS local_calendar_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    db.transaction(() => {
      const seeded = db.prepare("SELECT value FROM local_calendar_meta WHERE key = 'initialized'").get();
      if (!seeded) {
        const calendar: LocalCalendar = { id: randomUUID(), name: 'My calendar', color: '#2563eb', provider: 'local', visible: true, blocksAvailability: true, isDefault: true };
        if (!db.prepare('SELECT id FROM local_calendars LIMIT 1').get()) db.prepare('INSERT INTO local_calendars(id, data) VALUES (?, ?)').run(calendar.id, JSON.stringify(calendar));
        db.prepare("INSERT INTO local_calendar_meta(key, value) VALUES ('initialized', '1')").run();
      }
      db.prepare('INSERT OR IGNORE INTO local_calendar_preferences(id, data) VALUES (1, ?)').run(JSON.stringify(defaultPreferences()));
    })();
    this.initialized = db;
    return db;
  }

  private calendars(): LocalCalendar[] {
    return (this.database().prepare('SELECT id, data FROM local_calendars ORDER BY id').all() as Array<{ id: string; data: string }>).map(row => {
      const calendar = JSON.parse(row.data) as LocalCalendar;
      if (!calendar || calendar.id !== row.id || calendar.provider !== 'local' || typeof calendar.visible !== 'boolean' || typeof calendar.blocksAvailability !== 'boolean' || typeof calendar.isDefault !== 'boolean' || typeof calendar.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(calendar.color)) throw new UserFacingError('A saved calendar is invalid. Availability could not be checked.');
      textValue(calendar.id, 'saved calendar identifier', 200, true);
      textValue(calendar.name, 'saved calendar name', 100, true);
      return calendar;
    }).sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  private preferences(): LocalCalendarPreferences {
    const row = this.database().prepare('SELECT data FROM local_calendar_preferences WHERE id = 1').get() as { data: string };
    return validatePreferences(JSON.parse(row.data) as LocalCalendarPreferences);
  }

  getPreferences(): LocalCalendarPreferences { return this.preferences(); }

  getCalendars(): LocalCalendar[] { return this.calendars(); }

  getEvent(id: string): LocalCalendarEvent | undefined {
    textValue(id, 'event identifier', 200, true);
    return this.events().find(event => event.id === id);
  }

  /** The single meeting kept apart from its series at `originalStartMs`, if there is one. */
  getOccurrence(seriesId: string, originalStartMs: number): LocalCalendarEvent | undefined {
    return this.events().find(event => event.parentEventId === seriesId && event.originalStartMs === originalStartMs);
  }

  /**
   * The organizer's version of a meeting, used only by validated incoming
   * invitations. It replaces what the organizer owns (title, place, time,
   * recurrence). What the user decided about the meeting survives it: the
   * caller puts the series' own personal fields on `event`, and this keeps the
   * single meetings the user deleted and the ones they set something on.
   */
  applyInvitationSeries(request: { eventId?: string; uid: string; event: LocalCalendarEventInput;
    /** Meetings the organizer has cancelled and not since brought back. */
    excludedStarts?: number[];
    /** Every start the organizer ever cancelled: gone from the saved series by their hand, not the user's. */
    cancelledByOrganizer?: number[];
    /** Meetings the organizer moved or changed, with the user's own fields already on them. */
    moved?: Array<{ id: string; startMs: number; event: LocalCalendarEventInput }>;
    /** What the user set on meetings of it that stood on their own until now. */
    kept?: Array<PersonalFields & { id: string; startMs: number }>;
    /** What the email this comes from may still cost. */
    budget?: LocalCalendarExpansionBudget }): LocalCalendarEvent {
    this.requireCalendar(request.event?.calendarId);
    textValue(request.uid, 'invitation identifier', 500, true);
    const id = request.eventId ?? randomUUID();
    textValue(id, 'event identifier', 200, true);
    const events = this.events();
    const previous = events.find(event => event.id === id);
    if (previous?.parentEventId) throw new UserFacingError('An invitation cannot replace a detached occurrence.');
    const event = validateEvent(request.event, id, this.clock());
    const excludedStarts = [...new Set(request.excludedStarts ?? [])];
    if (excludedStarts.length > MAX_CHANGED_MEETINGS || excludedStarts.some(start => !Number.isSafeInteger(start))) throw calendarRefusal('SERIES_CHANGE_UNSUPPORTED', 'Too many or invalid invitation occurrence cancellations.');
    const budget = request.budget ?? { remaining: 100_000 };
    const moved = request.moved ?? [];
    const meetings = meetingsAt(event, [...excludedStarts, ...moved.map(item => item.startMs)], budget);
    if (excludedStarts.some(start => !meetings.has(start))) throw calendarRefusal('NOT_IN_SERIES', 'A cancelled occurrence does not belong to this invitation.');
    if (moved.some(item => !meetings.has(item.startMs))) throw calendarRefusal('NOT_IN_SERIES', 'A changed occurrence does not belong to this invitation.');
    const removed = new Set(excludedStarts);
    const singles = new Map<number, LocalCalendarEvent>();
    if (event.recurrence) {
      const before = previous ?? event;
      const children = events.filter(value => value.parentEventId === id);
      const notByUser = new Set([...(request.cancelledByOrganizer ?? []), ...children.map(child => child.originalStartMs!)]);
      const deleted = (previous?.excludedStarts ?? []).filter(start => !notByUser.has(start));
      const own = [...children.map(child => ({ ...personalFields(child), id: child.id, startMs: child.originalStartMs! })), ...(request.kept ?? [])]
        .filter(item => JSON.stringify(personalFields(item)) !== JSON.stringify(personalFields(before)));
      const now = sameOccurrences(before, event, [...deleted, ...own.map(item => item.startMs)], budget);
      for (const start of deleted) if (now.has(start)) removed.add(now.get(start)!.startMs);
      for (const item of own) {
        const match = now.get(item.startMs);
        if (!match || removed.has(match.startMs)) continue;
        singles.set(match.startMs, { ...validateEvent({ ...singleOccurrence(event, match), ...personalFields(item), busy: event.busy === before.busy ? item.busy : event.busy }, item.id, this.clock()), parentEventId: id, originalStartMs: match.startMs });
      }
    }
    for (const { id: singleId, startMs, event: changed } of moved) {
      if (!removed.has(startMs)) singles.set(startMs, { ...validateEvent({ ...changed, recurrence: undefined }, textValue(singleId, 'event identifier', 200, true), this.clock()), parentEventId: id, originalStartMs: startMs });
    }
    if (removed.size || singles.size) event.excludedStarts = [...new Set([...removed, ...singles.keys()])];
    const db = this.database();
    db.transaction(() => {
      db.prepare('DELETE FROM local_calendar_events WHERE id = ? OR parent_id = ?').run(id, id);
      this.writeEvent(event, request.uid);
      for (const single of singles.values()) this.writeEvent(single);
    })();
    return event;
  }

  /** A change to a whole series: the event itself and every single meeting kept apart from it. */
  updateSeries(id: string, change: (event: LocalCalendarEvent) => Partial<PersonalFields & Pick<LocalCalendarEvent, 'status' | 'calendarId'>>): LocalCalendarEvent {
    const updated = this.events().filter(event => event.id === id || event.parentEventId === id).map(event => {
      const next = { ...event, ...change(event) };
      this.requireCalendar(next.calendarId);
      return { ...next, ...validateEvent(next, event.id, this.clock()) };
    });
    const master = updated.find(event => event.id === id);
    if (!master) throw new UserFacingError('Event not found.');
    this.database().transaction(() => { for (const event of updated) this.writeEvent(event); })();
    return master;
  }

  /** Marks events cancelled, all at once: a stranger can send any number of single meetings. */
  cancelEvents(events: Iterable<LocalCalendarEvent>): LocalCalendarEvent[] {
    const cancelled = [...events].map((event): LocalCalendarEvent => ({ ...event, status: 'cancelled', busy: false, updatedAt: this.clock() }));
    this.database().transaction(() => { for (const event of cancelled) this.writeEvent(event); })();
    return cancelled;
  }

  /** Takes events that are no series off the calendar, all at once. */
  removeEvents(ids: Iterable<string>): void {
    const remove = this.database().prepare('DELETE FROM local_calendar_events WHERE id = ?');
    this.database().transaction(() => { for (const id of ids) remove.run(id); })();
  }

  /** One meeting of a series as it is now: the one kept apart, or the series' own at that start. */
  occurrenceOf(series: LocalCalendarEvent, startMs: number): LocalCalendarEventInput | undefined {
    const single = this.getOccurrence(series.id, startMs);
    if (single) return single;
    const found = expandLocalEvent(series, { startMs, endMs: startMs + 1 }).find(value => value.startMs === startMs);
    return found && singleOccurrence(series, found);
  }

  /**
   * When the first meeting of an event that is on the calendar starts: the first
   * of a series may be moved, cancelled or deleted. Undefined when there is
   * none within its first 400 days, or the calendar ends before that: this only
   * picks which meeting to open, and must not keep an invitation from being read.
   */
  firstStart(event: LocalCalendarEvent): number | undefined {
    if (!event.recurrence || !event.excludedStarts?.length) return event.startMs;
    let first: LocalCalendarOccurrence | undefined;
    try { [first] = expandLocalEvent(event, { startMs: event.startMs, endMs: event.startMs + MAX_RANGE_DAYS * DAY_MS }); } catch { return undefined; }
    const starts = this.events().filter(value => value.parentEventId === event.id).map(value => value.startMs);
    if (first) starts.push(first.startMs);
    return starts.length ? Math.min(...starts) : undefined;
  }

  /** Every saved event, by id. Single meetings kept apart from a series are events of their own here. */
  getEvents(): Map<string, LocalCalendarEvent> { return new Map(this.events().map(event => [event.id, event])); }

  /** Gives events without a reminder one: minutes by event id, a series' own meetings included. Whole days get none. */
  fillReminders(minutes: ReadonlyMap<string, number>): void {
    const events = this.events();
    this.database().transaction(() => {
      for (const event of events) {
        const reminderMinutes = minutes.get(event.parentEventId ?? event.id);
        if (reminderMinutes !== undefined && event.reminderMinutes === null && !event.allDay) this.writeEvent({ ...event, reminderMinutes, updatedAt: this.clock() });
      }
    })();
  }

  /** Takes meetings off series: their starts, by the series' event id. The meetings the user or the organizer changed stay. */
  leaveOut(starts: ReadonlyMap<string, readonly number[]>): void {
    const events = this.events();
    this.database().transaction(() => {
      for (const event of events) {
        const more = starts.get(event.id);
        if (more) this.writeEvent({ ...event, excludedStarts: [...new Set([...(event.excludedStarts ?? []), ...more])], updatedAt: this.clock() });
      }
    })();
  }

  private events(): LocalCalendarEvent[] {
    const rows = this.database().prepare('SELECT id, calendar_id, parent_id, original_start, data FROM local_calendar_events LIMIT 10001').all() as Array<{ id: string; calendar_id: string; parent_id: string | null; original_start: number | null; data: string }>;
    if (rows.length > 10_000) throw new UserFacingError('Too many saved calendar events to check safely.');
    return rows.map(row => {
      const stored = JSON.parse(row.data) as LocalCalendarEvent;
      if (!stored || stored.id !== row.id || stored.calendarId !== row.calendar_id || (stored.parentEventId ?? null) !== row.parent_id || (stored.originalStartMs ?? null) !== row.original_start || !Number.isSafeInteger(stored.updatedAt)) throw new UserFacingError('A saved calendar event is invalid. Availability could not be checked.');
      textValue(stored.id, 'saved event identifier', 200, true);
      // Corruption must fail availability rather than silently discard busy events.
      const event = validateEvent(stored, stored.id, stored.updatedAt);
      if (event.startMs !== stored.startMs || event.endMs !== stored.endMs) throw new UserFacingError('A saved all-day event is invalid. Availability could not be checked.');
      if (stored.excludedStarts !== undefined && (!Array.isArray(stored.excludedStarts) || stored.excludedStarts.some(start => !Number.isSafeInteger(start)))) throw new UserFacingError('A saved calendar exception is invalid.');
      if (stored.parentEventId && (!Number.isSafeInteger(stored.originalStartMs) || stored.recurrence)) throw new UserFacingError('A saved calendar exception is invalid.');
      return { ...event, ...(stored.excludedStarts ? { excludedStarts: stored.excludedStarts } : {}), ...(stored.parentEventId ? { parentEventId: stored.parentEventId, originalStartMs: stored.originalStartMs } : {}) };
    });
  }

  private requireCalendar(id: string): LocalCalendar {
    const calendar = this.calendars().find(value => value.id === id);
    if (!calendar) throw new UserFacingError('Calendar not found.');
    return calendar;
  }

  private writeEvent(event: LocalCalendarEvent, uid?: string): void {
    const db = this.database();
    const previous = db.prepare('SELECT uid FROM local_calendar_events WHERE id = ?').get(event.id) as { uid: string } | undefined;
    db.prepare(`INSERT INTO local_calendar_events(id, calendar_id, parent_id, original_start, uid, data) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET calendar_id=excluded.calendar_id, parent_id=excluded.parent_id, original_start=excluded.original_start, uid=excluded.uid, data=excluded.data`)
      .run(event.id, event.calendarId, event.parentEventId ?? null, event.originalStartMs ?? null, uid ?? previous?.uid ?? `${event.id}@sarvinbox.local`, JSON.stringify(event));
  }

  private occurrences(range: LocalCalendarRange, calendarIds?: Set<string>): LocalCalendarOccurrence[] {
    validateRange(range);
    const budget = { remaining: 100_000 };
    const result = this.events().filter(event => !calendarIds || calendarIds.has(event.calendarId)).flatMap(event => expandLocalEvent(event, range, false, budget));
    if (result.length > MAX_OCCURRENCES) throw new UserFacingError('Too many calendar occurrences to check safely. Narrow the date range.');
    return result.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.occurrenceId.localeCompare(b.occurrenceId));
  }

  snapshot(range: LocalCalendarRange): LocalCalendarSnapshot {
    validateRange(range);
    return { calendars: this.calendars(), preferences: this.preferences(), occurrences: this.occurrences(range) };
  }

  saveCalendar(input: Omit<LocalCalendar, 'id' | 'provider'> & { id?: string }): LocalCalendar {
    const calendars = this.calendars();
    if (input.id && !calendars.some(value => value.id === input.id)) throw new UserFacingError('Calendar not found.');
    if (!/^#[0-9a-f]{6}$/i.test(input.color) || typeof input.visible !== 'boolean' || typeof input.blocksAvailability !== 'boolean' || typeof input.isDefault !== 'boolean') throw new UserFacingError('Invalid calendar settings.');
    const calendar: LocalCalendar = { id: input.id ?? randomUUID(), name: textValue(input.name, 'calendar name', 100, true), color: input.color, provider: 'local', visible: input.visible, blocksAvailability: input.blocksAvailability, isDefault: input.isDefault || calendars.length === 0 };
    const updated = [...calendars.filter(value => value.id !== calendar.id), calendar];
    if (calendar.isDefault) updated.forEach(value => { value.isDefault = value.id === calendar.id; });
    if (!updated.some(value => value.isDefault)) { calendar.isDefault = true; }
    const db = this.database();
    db.transaction(() => { updated.forEach(value => db.prepare('INSERT OR REPLACE INTO local_calendars(id, data) VALUES (?, ?)').run(value.id, JSON.stringify(value))); })();
    return calendar;
  }

  deleteCalendar(id: string): null {
    this.requireCalendar(id);
    const remaining = this.calendars().filter(calendar => calendar.id !== id);
    if (remaining.length && !remaining.some(calendar => calendar.isDefault)) remaining[0]!.isDefault = true;
    const db = this.database();
    db.transaction(() => {
      db.prepare('DELETE FROM local_calendar_events WHERE calendar_id = ? OR parent_id IN (SELECT id FROM local_calendar_events WHERE calendar_id = ?)').run(id, id);
      db.prepare('DELETE FROM local_calendars WHERE id = ?').run(id);
      remaining.forEach(value => db.prepare('UPDATE local_calendars SET data = ? WHERE id = ?').run(JSON.stringify(value), value.id));
    })();
    return null;
  }

  savePreferences(preferences: LocalCalendarPreferences): LocalCalendarPreferences {
    const value = validatePreferences(preferences);
    this.database().prepare('UPDATE local_calendar_preferences SET data = ? WHERE id = 1').run(JSON.stringify(value));
    return value;
  }

  saveEvent(input: LocalCalendarEventInput): LocalCalendarEvent {
    this.requireCalendar(input?.calendarId);
    const events = this.events();
    const selected = input.id ? events.find(event => event.id === input.id) : undefined;
    if (input.id && !selected) throw new UserFacingError('Event not found.');
    const master = selected?.parentEventId ? events.find(event => event.id === selected.parentEventId) : selected;
    if (selected?.parentEventId && !master) throw new UserFacingError('Recurring event not found.');
    const occurrenceStart = input.occurrenceStartMs ?? selected?.originalStartMs;
    if (input.scope === 'occurrence' && master?.recurrence) {
      if (input.calendarId !== master.calendarId) throw new UserFacingError('Move the whole series to change its calendar.');
      if (!Number.isSafeInteger(occurrenceStart) || !expandLocalEvent(master, { startMs: occurrenceStart!, endMs: occurrenceStart! + 1 }, true).some(value => value.startMs === occurrenceStart)) throw new UserFacingError('This occurrence does not belong to the series.');
      const existing = events.find(event => event.parentEventId === master.id && event.originalStartMs === occurrenceStart);
      const replacement: LocalCalendarEvent = { ...validateEvent({ ...input, recurrence: undefined }, existing?.id ?? randomUUID(), this.clock()), parentEventId: master.id, originalStartMs: occurrenceStart };
      const updated = { ...master, excludedStarts: [...new Set([...(master.excludedStarts ?? []), occurrenceStart!])], updatedAt: this.clock() };
      const db = this.database();
      db.transaction(() => { this.writeEvent(updated); this.writeEvent(replacement); })();
      return replacement;
    }
    const value = validateEvent(input, master?.id ?? input.id ?? randomUUID(), this.clock());
    const singles = master ? events.filter(event => event.parentEventId === master.id) : [];
    const deleted = (master?.excludedStarts ?? []).filter(start => !singles.some(single => single.originalStartMs === start));
    let kept = singles;
    if (master?.recurrence && value.recurrence && (deleted.length || singles.length)) {
      value.excludedStarts = master.excludedStarts;
      if (scheduleOf(master) !== scheduleOf(value)) {
        const { now, ended } = movedOccurrences(master, value, [...deleted, ...singles.map(single => single.originalStartMs!)]);
        if (input.dropChangedMeetings !== true && singles.some(single => !now.has(single.originalStartMs!) && !ended.has(single.originalStartMs!))) {
          throw new UserFacingError('Some meetings of this series were changed one by one, and the series no longer meets on their days. Those changes will be lost.', { code: CHANGED_MEETINGS_LOST });
        }
        kept = singles.flatMap(single => { const meeting = now.get(single.originalStartMs!); return meeting ? [movedSingle(single, master, value, meeting, this.clock())] : []; });
        value.excludedStarts = [...deleted, ...singles.map(single => single.originalStartMs!)].flatMap(start => now.get(start)?.startMs ?? []);
      }
    }
    const db = this.database();
    db.transaction(() => {
      this.writeEvent(value);
      if (!master || !singles.length) return;
      if (!value.recurrence || kept !== singles) db.prepare('DELETE FROM local_calendar_events WHERE parent_id = ?').run(master.id);
      if (!value.recurrence) return;
      if (kept !== singles) kept.forEach(single => this.writeEvent(single));
      else if (master.calendarId !== value.calendarId) singles.forEach(event => this.writeEvent({ ...event, calendarId: value.calendarId, updatedAt: this.clock() }));
    })();
    return value;
  }

  deleteEvent(request: { id: string; scope?: 'series' | 'occurrence'; occurrenceStartMs?: number }): null {
    const events = this.events();
    const selected = events.find(event => event.id === request?.id);
    if (!selected) throw new UserFacingError('Event not found.');
    const master = selected.parentEventId ? events.find(event => event.id === selected.parentEventId) : selected;
    if (!master) throw new UserFacingError('Recurring event not found.');
    const db = this.database();
    if (request.scope === 'occurrence' && master.recurrence) {
      const start = request.occurrenceStartMs ?? selected.originalStartMs;
      if (!Number.isSafeInteger(start) || !expandLocalEvent(master, { startMs: start!, endMs: start! + 1 }, true).some(value => value.startMs === start)) throw new UserFacingError('This occurrence does not belong to the series.');
      db.transaction(() => {
        this.writeEvent({ ...master, excludedStarts: [...new Set([...(master.excludedStarts ?? []), start!])], updatedAt: this.clock() });
        db.prepare('DELETE FROM local_calendar_events WHERE parent_id = ? AND original_start = ?').run(master.id, start!);
      })();
    } else db.transaction(() => { db.prepare('DELETE FROM local_calendar_events WHERE id = ? OR parent_id = ?').run(master.id, master.id); })();
    return null;
  }

  availability(request: LocalCalendarAvailabilityRequest): LocalCalendarAvailability {
    validateRange(request);
    const preferences = this.preferences();
    const timeZone = validateTimeZone(request.timeZone ?? preferences.timeZone);
    const durationMinutes = boundedInteger(request.durationMinutes ?? preferences.durationMinutes, 1, 1440, 'Meeting duration');
    const limit = boundedInteger(request.limit ?? 3, 1, 20, 'Number of slots');
    const calendars = this.calendars().filter(calendar => calendar.blocksAvailability);
    const result: LocalCalendarAvailability = { startMs: request.startMs, endMs: request.endMs, checkedAt: this.clock(), timeZone, durationMinutes, calendarIds: calendars.map(calendar => calendar.id), calendarNames: calendars.map(calendar => calendar.name), scope: 'local-only', status: calendars.length ? 'ready' : 'no_calendars', slots: [] };
    if (!calendars.length) return result;
    const before = preferences.bufferBeforeMinutes * 60_000;
    const after = preferences.bufferAfterMinutes * 60_000;
    // Events just outside the requested window can overlap it through their buffers.
    const busyRange = { startMs: request.startMs - before, endMs: request.endMs + after };
    if (busyRange.endMs - busyRange.startMs > 400 * DAY_MS) throw new UserFacingError('Choose a shorter availability range to include meeting buffers.');
    const busy = this.occurrences(busyRange, new Set(calendars.map(calendar => calendar.id))).filter(value => value.event.busy && value.event.status !== 'cancelled');
    const earliest = Math.max(request.startMs, result.checkedAt + preferences.minimumNoticeMinutes * 60_000);
    const firstDate = dateInTimeZone(earliest, preferences.timeZone);
    const finalDate = dateInTimeZone(request.endMs, preferences.timeZone);
    const clockMinutes = (text: string) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3));
    const exact = request.endMs - request.startMs === durationMinutes * 60_000;
    const precise = exact && (request.startMs % 60_000 !== 0 || request.endMs % 60_000 !== 0);
    const label = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', ...(precise ? { second: '2-digit' as const } : {}), timeZoneName: 'short', hourCycle: 'h23' });
    const endLabel = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', ...(precise ? { second: '2-digit' as const } : {}), hourCycle: 'h23' });
    const inWorkingInterval = (startMs: number, endMs: number, localDate: string) => {
      const inWorkingHours = (instant: number) => {
        const wall = instantToWallClock(instant, preferences.timeZone);
        return wall.slice(0, 10) === localDate && wall.slice(11) >= preferences.workingStart && wall.slice(11) < preferences.workingEnd;
      };
      if (!inWorkingHours(startMs) || !inWorkingHours(endMs - 1)) return false;
      // A fall-back transition can leave and re-enter a working window even
      // when both endpoints fit. Working boundaries have minute precision, so
      // probing each minute keeps the complete interval inside working hours.
      for (let instant = Math.ceil(startMs / 60_000) * 60_000; instant < endMs; instant += 60_000) if (!inWorkingHours(instant)) return false;
      return true;
    };
    if (exact) {
      // A user-entered time (or send-time recheck) is an exact instant, not a
      // request to round up to the suggestion grid. Do not reconstruct it from
      // wall time: doing so would lose seconds and the later repeated DST hour.
      const startMs = request.startMs;
      const endMs = request.endMs;
      if (startMs < earliest || busy.some(value => value.startMs < endMs + after && value.endMs > startMs - before)) return result;
      const localDate = dateInTimeZone(startMs, preferences.timeZone);
      if (!preferences.workingDays.includes(localWeekDay(localDate))) return result;
      if (!inWorkingInterval(startMs, endMs, localDate)) return result;
      result.slots.push({ startMs, endMs, label: `${label.format(startMs)} – ${endLabel.format(endMs)}` });
      return result;
    }
    let candidateCount = 0;
    const free: typeof result.slots = [];
    for (let date = firstDate, daysWithRoom = 0; date <= finalDate && daysWithRoom < limit; date = addLocalDays(date, 1)) {
      if (!preferences.workingDays.includes(localWeekDay(date))) continue;
      const known = free.length;
      const workEnd = wallClockToInstant(`${date}T${preferences.workingEnd}`, preferences.timeZone);
      for (let minute = clockMinutes(preferences.workingStart); minute < clockMinutes(preferences.workingEnd); minute += preferences.slotIntervalMinutes) {
        if (++candidateCount > 30_000) throw new UserFacingError('Too many possible meeting slots to check safely. Narrow the availability range or increase the slot interval.');
        const wall = `${date}T${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
        let startMs: number;
        try { startMs = wallClockToInstant(wall, preferences.timeZone); }
        catch (error) { if (isNonexistentLocalTimeError(error)) continue; throw error; }
        const endMs = startMs + durationMinutes * 60_000;
        // Never two offers that overlap: only one of them could be accepted.
        if (startMs < Math.max(earliest, free.at(-1)?.endMs ?? 0) || endMs > request.endMs || endMs > workEnd || busy.some(value => value.startMs < endMs + after && value.endMs > startMs - before) || !inWorkingInterval(startMs, endMs, date)) continue;
        free.push({ startMs, endMs, label: `${label.format(startMs)} – ${endLabel.format(endMs)}` });
      }
      if (free.length > known) daysWithRoom++;
    }
    // A choice, not three times in a row: the first free time, the last of these days, and between.
    return { ...result, slots: spreadOver(free, limit) };
  }

  importIcs(request: { calendarId: string; text: string }): LocalCalendarImportResult {
    this.requireCalendar(request?.calendarId);
    const db = this.database();
    const previous = db.prepare('SELECT id, uid, data FROM local_calendar_events WHERE calendar_id = ? AND parent_id IS NULL').all(request.calendarId) as EventRow[];
    const ids = new Map(previous.map(event => [event.uid, event.id]));
    const { series: parsed, skipped } = readCalendarFile(request.text, request.calendarId, this.clock(), this.preferences().timeZone, new Set(ids.keys()));
    // Read before anything is replaced: notes we cannot read are a reason to stop, not to lose them.
    const saved = parsed.some(item => ids.has(item.uid)) ? this.events() : [];
    const budget = { remaining: 100_000 };
    db.transaction(() => {
      for (const item of parsed) {
        const masterId = ids.get(item.uid) ?? item.event.id;
        const { event, exceptions } = ids.has(item.uid) ? withSavedNotes(item, saved.filter(value => value.id === masterId || value.parentEventId === masterId), budget) : item;
        if (ids.has(item.uid)) db.prepare('DELETE FROM local_calendar_events WHERE id = ? OR parent_id = ?').run(masterId, masterId);
        this.writeEvent({ ...event, id: masterId }, item.uid);
        exceptions.forEach(exception => this.writeEvent({ ...exception, parentEventId: masterId }, item.uid));
      }
    })();
    return { imported: parsed.reduce((total, item) => total + 1 + item.exceptions.length, 0), ...(skipped.length ? { skipped } : {}) };
  }

  exportIcs(request: { calendarId: string }): { text: string } {
    const calendar = this.requireCalendar(request?.calendarId);
    const rows = this.database().prepare('SELECT id, uid, data FROM local_calendar_events WHERE calendar_id = ?').all(calendar.id) as EventRow[];
    if (rows.length > 2000) throw new UserFacingError('This calendar is too large to export in one file.');
    return { text: exportLocalCalendarIcs(calendar, rows.map(row => ({ event: JSON.parse(row.data) as LocalCalendarEvent, uid: row.uid })), this.clock()) };
  }

  /**
   * The reminders to show now. One that became due while nothing was checking
   * (the computer slept, Inbox was closed) is still shown once, as long as its
   * event has not started. One that was already due when the event was made or
   * changed was never missed: it is only shown within half an hour, as before.
   */
  dueReminders(now = this.clock()): LocalCalendarReminder[] {
    if (!Number.isSafeInteger(now)) throw new UserFacingError('Invalid reminder time.');
    const db = this.database();
    const checkedAt = this.remindersCheckedAt();
    const snoozed = (db.prepare('SELECT occurrence_id, event_id, due_at FROM local_calendar_snoozes WHERE due_at <= ?').all(now) as Array<{ occurrence_id: string; event_id: string; due_at: number }>);
    const reminders: LocalCalendarReminder[] = [];
    for (const occurrence of this.occurrences({ startMs: now - RECENT_MS, endMs: now + MAX_REMINDER_MINUTES * 60_000 + 1 })) {
      const event = occurrence.event;
      if (event.status === 'cancelled' || occurrence.endMs <= now) continue;
      let id: string | undefined;
      let late = false;
      if (event.reminderMinutes !== null) {
        const dueAt = occurrence.startMs - event.reminderMinutes * 60_000;
        const missed = dueAt >= (checkedAt ?? event.updatedAt) && occurrence.startMs > now;
        if (dueAt <= now && (dueAt >= now - RECENT_MS || missed)) {
          const own = `${occurrence.occurrenceId}:${event.reminderMinutes}:${occurrence.startMs}`;
          if (!db.prepare('SELECT id FROM local_calendar_reminders WHERE id = ?').get(own)) { id = own; late = dueAt < now - LATE_MS; }
        }
      }
      // A single event keeps its snooze when it is moved; its occurrence has another name then.
      const snooze = id ? undefined : snoozed.find(row => row.occurrence_id === occurrence.occurrenceId || (!event.recurrence && !event.parentEventId && row.event_id === event.id));
      // Asked for again: what matters now is how long it still is.
      if (snooze) { id = `${SNOOZE_PREFIX}${snooze.occurrence_id}:${snooze.due_at}`; late = true; }
      if (id) reminders.push({ id, eventId: occurrence.eventId, occurrenceId: occurrence.occurrenceId, title: event.title, startMs: occurrence.startMs, timeZone: event.timeZone, ...(event.allDay ? { allDay: true } : {}), ...(this.isInvited(occurrence.eventId) ? { invited: true } : {}), ...(late ? { late: true } : {}) });
    }
    return reminders;
  }

  private remindersCheckedAt(): number | undefined {
    const row = this.database().prepare("SELECT value FROM local_calendar_meta WHERE key = 'reminders_checked'").get() as { value: string } | undefined;
    const value = Number(row?.value);
    return row && Number.isSafeInteger(value) ? value : undefined;
  }

  /** Every reminder due by now has been shown. Written at most every ten minutes: half an hour is looked back over anyway. */
  markRemindersChecked(now = this.clock()): void {
    const previous = this.remindersCheckedAt();
    if (previous !== undefined && now >= previous && now - previous < 10 * 60_000) return;
    const db = this.database();
    db.prepare("INSERT INTO local_calendar_meta(key, value) VALUES ('reminders_checked', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(now));
    // Of an event that was deleted or is over: nothing shows them any more.
    db.prepare('DELETE FROM local_calendar_snoozes WHERE due_at < ?').run(now - DAY_MS);
  }

  /** Reminds once more, `minutes` from now, while the event is not over by then. */
  snoozeReminder(request: { occurrenceId: string; startMs: number; minutes: number }): { dueAt: number } {
    if (!request || !SNOOZE_MINUTES.includes(request.minutes)) throw new UserFacingError('Choose 5 or 15 minutes.');
    const occurrenceId = textValue(request.occurrenceId, 'event', 300, true);
    if (!Number.isSafeInteger(request.startMs)) throw new UserFacingError('Event not found.');
    const now = this.clock();
    const occurrence = this.occurrences({ startMs: request.startMs, endMs: request.startMs + 1 }).find(value => value.occurrenceId === occurrenceId && value.startMs === request.startMs);
    if (!occurrence || occurrence.event.status === 'cancelled') throw new UserFacingError('Event not found.');
    const dueAt = now + request.minutes * 60_000;
    if (occurrence.endMs <= dueAt) throw new UserFacingError('This event is over by then.');
    this.database().prepare('INSERT INTO local_calendar_snoozes(occurrence_id, event_id, due_at) VALUES (?, ?, ?) ON CONFLICT(occurrence_id) DO UPDATE SET due_at = excluded.due_at')
      .run(occurrenceId, occurrence.event.id, dueAt);
    return { dueAt };
  }

  private isInvited(eventId: string): boolean {
    const row = this.database().prepare('SELECT uid FROM local_calendar_events WHERE id = ?').get(eventId) as { uid: string } | undefined;
    return !!row && /^invitation-.*@sarvinbox\.local$/.test(row.uid);
  }

  markReminderDelivered(id: string): void {
    textValue(id, 'reminder', 500, true);
    const db = this.database();
    if (id.startsWith(SNOOZE_PREFIX)) db.prepare(`DELETE FROM local_calendar_snoozes WHERE ? || occurrence_id || ':' || due_at = ?`).run(SNOOZE_PREFIX, id);
    else db.prepare('INSERT OR IGNORE INTO local_calendar_reminders(id, delivered_at) VALUES (?, ?)').run(id, this.clock());
  }
}

let singleton: LocalCalendarService | undefined;
export function getLocalCalendarService(): LocalCalendarService { return singleton ??= new LocalCalendarService(); }
