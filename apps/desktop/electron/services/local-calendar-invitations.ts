import { createHash, randomUUID } from 'node:crypto';

import { isUserFacingError, UserFacingError } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import ICAL from 'ical.js';

import type { LocalCalendarInvitation, LocalCalendarInvitationEmailRequest, LocalCalendarInvitationIngestInput, LocalCalendarInvitationIngestResult, LocalCalendarInvitationParticipation, LocalCalendarInvitationResponse, LocalCalendarInvitationResponseRequest, LocalCalendarPreparedInvitationResponse } from '../../src/types/calendar-invitations';
import type { LocalCalendarEvent, LocalCalendarEventInput, LocalCalendarEventSource } from '../../src/types/local-calendar';
import { addLocalDays, defaultReminderMinutes, localDateDifference, startOfLocalDate, validLocalDate, validateTimeZone } from '../../src/utils/local-calendar';

import { getCoreDb } from './core-db';
import { parseLocalCalendarIcs } from './local-calendar-ics';
import { CalendarInvitationValidationError, invitationEmailAddress, parseIncomingCalendarInvitation, type IncomingOccurrenceChange, type ParsedIncomingCalendarInvitation, type RefusedInvitationChange } from './local-calendar-invitation-parser';
import { MAX_CHANGED_MEETINGS, validateEvent } from './local-calendar-model';
import { meetingsAt, type LocalCalendarExpansionBudget } from './local-calendar-recurrence';
import { calendarRefusal, calendarRefusalCode, type CalendarRefusalCode } from './local-calendar-refusals';
import { LocalCalendarService, personalFields } from './local-calendar-service';

export { CalendarInvitationValidationError } from './local-calendar-invitation-parser';
type DatabaseSource = Database.Database | (() => Database.Database);
interface Revision { sequence: number; dtstampMs: number }
interface StoredInvitation extends Revision {
  id: string; accountId: string; accountEmail: string; organizer: string; organizerName?: string; uid: string;
  eventId?: string; calendarId?: string; title: string; response: LocalCalendarInvitationParticipation;
  seriesCancelled: boolean; versionToken: string; deliveryToken?: string; unsentAnswer?: UnsentAnswer;
  /** What the organizer had been answered when they changed the time. Gone with the user's next answer. */
  answerBeforeChange?: LocalCalendarInvitationResponse;
  /** The answer that was still on its way then. It says more than the one above, unless the user took it out of the Outbox. */
  unsentBeforeChange?: UnsentAnswer;
  fingerprint: string; replyTemplate: string; replyTimeZone?: string;
  method: 'REQUEST' | 'CANCEL' | null;
  /** The lowest SEQUENCE the series is known to have had its present times at. */
  timesSince?: number;
  /** The highest SEQUENCE of an earlier version known to have had other times. Absent: no earlier version with other times has reached us. */
  otherTimesAt?: number;
  /** The newest version that came with a list of the meetings changed in it: it replaces every change older than itself. */
  listedAt?: Revision;
  /** Dates an earlier version left out and the present one has again, with the newest version that left each out: changes from before it are gone. */
  restored?: Record<string, Revision>;
  /** The dates the organizer left out of the series (EXDATE) are off the calendar. */
  datesLeftOut?: true;
  /** The meeting's reminder is settled: the default was applied once, or the user saved their own choice. */
  reminderSettled?: boolean;
  /** The organizer changed this in a way the app could not apply: the saved time may be old. */
  unreadChange?: Revision & { emailId: string; single: boolean;
    /** The one meeting it is about; without it, every meeting of the series may be. */
    startMs?: number;
    /** The change itself is saved, but it is to a version of the series that has not reached us. */
    waiting?: true };
}
/** The answer the user chose last while no mail server has taken it: the email carrying it has this token in its Outbox row. */
export interface UnsentAnswer { response: LocalCalendarInvitationResponse; deliveryToken: string }
/** Answers only the Outbox can tell the fate of. `withUnsentResponses` asks it, and takes them out of what the window gets. */
export interface UnsentAnswers { unsentAnswer?: UnsentAnswer; unsentBeforeChange?: UnsentAnswer }
/** The email an event came from, and who sent the invitation. */
export type InvitationSource = LocalCalendarEventSource & UnsentAnswers;
export type LinkedInvitation = LocalCalendarInvitation & UnsentAnswers;
interface InvitationRow { id: string; account_id: string; organizer: string; uid: string; data: string }
interface SourceRow { invitation_id: string; original_start: number | null }
/** An email, its invitation and, if it is about one meeting, what is saved about that. */
interface EmailRow extends InvitationRow { email_id: string; original_start: number | null; sequence: number | null; dtstamp_ms: number | null; position: number;
  event_id: string | null; original_date: string | null; superseded: number | null;
  /** 1: the organizer cancelled this one meeting. */
  taken_off: number;
  change_sequence: number | null; change_dtstamp_ms: number | null }
/** What the organizer last said about one meeting of a series. */
interface OccurrenceRow { original_start: number; original_date: string | null; sequence: number; dtstamp_ms: number; fingerprint: string;
  /** 1: the user had deleted this meeting before the organizer cancelled or changed it. */
  user_deleted: number;
  /** The meeting as the organizer changed it (a LocalCalendarEvent as JSON). Null: cancelled. */
  moved: string | null;
  /** The calendar event showing the changed meeting: apart from its series, or alone when only this one was sent to us. */
  event_id: string | null;
  /** How a changed meeting stands against its series now: a `Standing`. */
  superseded: number }
/** The change is what the organizer last said about this meeting. */
const HOLDS = 0;
/** A later update of the whole series replaced it. */
const REPLACED = 1;
/** A later update raised the version, and nothing tells whether it changed the times too: no earlier version has reached us. */
const UNSURE = 2;
type Standing = typeof HOLDS | typeof REPLACED | typeof UNSURE;
/** What the organizer said about one meeting, set against the series as it is. */
interface SettledRow { row: OccurrenceRow; startMs: number; belongs: boolean; standing: Standing }
/** One email on its way into the calendar: what was read for it once, and what looking meetings up may still cost. */
interface Reading { input: Pick<LocalCalendarInvitationIngestInput, 'emailId' | 'organizerKnown'>; budget: LocalCalendarExpansionBudget; series?: LocalCalendarEvent }
/**
 * How many dates of a series one email may make the app walk through. A
 * stranger chooses the rule and how many meetings of it the email names, and
 * the walk holds up the whole app while it runs: this many take about a second.
 * A series of ten years, every day, is walked at most five times: 18,000.
 */
const EMAIL_WORK_LIMIT = 60_000;
/** What will be no different the next time the email is read. */
const FINAL_REFUSALS: ReadonlySet<CalendarRefusalCode> = new Set(['SERIES_TOO_LONG', 'SERIES_CHANGE_UNSUPPORTED', 'NOT_IN_SERIES']);
type OccurrenceOutcome = { status: LocalCalendarInvitationIngestResult['status']; event?: LocalCalendarEvent };
const responses: LocalCalendarInvitationResponse[] = ['accepted', 'tentative', 'declined'];
const compare = (a: Revision, b: Revision) => a.sequence - b.sequence || a.dtstampMs - b.dtstampMs;
const validIdentifier = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > 500 || /[\r\n]/.test(value) || value.includes('\u0000')) throw new CalendarInvitationValidationError(`Invalid invitation ${label}.`);
  return value;
};

/** Local-only iTIP state and calendar projection, in the encrypted app core DB. */
export class LocalCalendarInvitationService {
  private initialized: Database.Database | undefined;
  private readonly calendar: LocalCalendarService;
  constructor(private readonly source: DatabaseSource = getCoreDb, private readonly clock: () => number = Date.now) {
    this.calendar = new LocalCalendarService(source, clock);
  }

  private database(): Database.Database {
    const db = typeof this.source === 'function' ? this.source() : this.source;
    if (this.initialized === db) return db;
    // Initialize calendar tables on this same connection before nested atomic writes.
    this.calendar.getCalendars();
    db.exec(`
      CREATE TABLE IF NOT EXISTS local_calendar_invitations (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, organizer TEXT NOT NULL, uid TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(account_id, organizer, uid));
      CREATE TABLE IF NOT EXISTS local_calendar_invitation_emails (account_id TEXT NOT NULL, email_id TEXT NOT NULL, invitation_id TEXT NOT NULL, original_start INTEGER, PRIMARY KEY(account_id, email_id));
      CREATE INDEX IF NOT EXISTS local_calendar_invitation_source ON local_calendar_invitation_emails(invitation_id);
      CREATE TABLE IF NOT EXISTS local_calendar_invitation_cancellations (invitation_id TEXT NOT NULL, original_start INTEGER NOT NULL, original_date TEXT, sequence INTEGER NOT NULL, dtstamp_ms INTEGER NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(invitation_id, original_start));
    `);
    const cancellationColumns = db.prepare('PRAGMA table_info(local_calendar_invitation_cancellations)').all() as Array<{ name: string }>;
    if (!cancellationColumns.some(column => column.name === 'original_date')) db.exec('ALTER TABLE local_calendar_invitation_cancellations ADD COLUMN original_date TEXT');
    if (!cancellationColumns.some(column => column.name === 'user_deleted')) db.exec('ALTER TABLE local_calendar_invitation_cancellations ADD COLUMN user_deleted INTEGER NOT NULL DEFAULT 0');
    if (!cancellationColumns.some(column => column.name === 'moved')) db.exec('ALTER TABLE local_calendar_invitation_cancellations ADD COLUMN moved TEXT; ALTER TABLE local_calendar_invitation_cancellations ADD COLUMN event_id TEXT; ALTER TABLE local_calendar_invitation_cancellations ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0;');
    const emailColumns = db.prepare('PRAGMA table_info(local_calendar_invitation_emails)').all() as Array<{ name: string }>;
    if (!emailColumns.some(column => column.name === 'sequence')) db.exec('ALTER TABLE local_calendar_invitation_emails ADD COLUMN sequence INTEGER; ALTER TABLE local_calendar_invitation_emails ADD COLUMN dtstamp_ms INTEGER;');
    this.initialized = db; return db;
  }

  private decode(row: InvitationRow | undefined): StoredInvitation | undefined {
    if (!row) return undefined;
    let value: StoredInvitation;
    try { value = JSON.parse(row.data) as StoredInvitation; } catch { throw new UserFacingError('Saved invitation data could not be read.'); }
    if (!value || value.id !== row.id || value.accountId !== row.account_id || value.organizer !== row.organizer || value.uid !== row.uid || !Number.isSafeInteger(value.sequence) || value.sequence < -1 || !Number.isSafeInteger(value.dtstampMs) || typeof value.seriesCancelled !== 'boolean' || typeof value.versionToken !== 'string' || !value.versionToken || typeof value.replyTemplate !== 'string' || typeof value.fingerprint !== 'string' || typeof value.title !== 'string' || !['needs-action', ...responses].includes(value.response) || !['REQUEST', 'CANCEL', null].includes(value.method)) throw new UserFacingError('Saved invitation data is invalid.');
    try {
      validIdentifier(value.id, 'identifier'); validIdentifier(value.accountId, 'account'); validIdentifier(value.uid, 'UID');
      if (invitationEmailAddress(value.organizer) !== value.organizer || invitationEmailAddress(value.accountEmail) !== value.accountEmail || value.sequence > 2_147_483_647 || value.dtstampMs < 0 || value.title.length > 300 || value.replyTemplate.length > 256 * 1024) throw new UserFacingError('Invalid saved identity.');
      if (value.deliveryToken !== undefined) validIdentifier(value.deliveryToken, 'response delivery token');
      if (value.unsentAnswer !== undefined && (value.unsentAnswer?.deliveryToken !== value.deliveryToken || !responses.includes(value.unsentAnswer?.response))) throw new UserFacingError('Invalid saved answer.');
      // Only a note: not worth losing the meeting over.
      if (value.answerBeforeChange !== undefined && !responses.includes(value.answerBeforeChange)) delete value.answerBeforeChange;
      if (value.unsentBeforeChange !== undefined && (typeof value.unsentBeforeChange?.deliveryToken !== 'string' || !responses.includes(value.unsentBeforeChange.response))) delete value.unsentBeforeChange;
      if (value.eventId !== undefined) validIdentifier(value.eventId, 'event');
      if (value.calendarId !== undefined) validIdentifier(value.calendarId, 'calendar');
      if (value.replyTimeZone !== undefined) validateTimeZone(value.replyTimeZone);
    } catch { throw new UserFacingError('Saved invitation identity is invalid.'); }
    return value;
  }

  private byId(id: string): StoredInvitation | undefined { return this.decode(this.database().prepare('SELECT * FROM local_calendar_invitations WHERE id = ?').get(id) as InvitationRow | undefined); }
  private byEvent(eventId: string): StoredInvitation | undefined {
    // A damaged record is skipped here, not failed on: it belongs to some other meeting or to none.
    return this.decode(this.database().prepare(`SELECT * FROM local_calendar_invitations WHERE CASE WHEN json_valid(data) THEN json_extract(data, '$.eventId') END = @eventId
      OR id IN (SELECT invitation_id FROM local_calendar_invitation_cancellations WHERE event_id = @eventId) LIMIT 1`).get({ eventId }) as InvitationRow | undefined);
  }
  private write(value: StoredInvitation): void {
    this.database().prepare('INSERT INTO local_calendar_invitations(id, account_id, organizer, uid, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(value.id, value.accountId, value.organizer, value.uid, JSON.stringify(value));
  }
  private linkedEvent(value: StoredInvitation): LocalCalendarEvent | undefined {
    if (!value.eventId) return undefined;
    const event = this.calendar.getEvent(value.eventId);
    const stored = this.database().prepare('SELECT uid FROM local_calendar_events WHERE id = ?').get(value.eventId) as { uid: string } | undefined;
    if (stored && stored.uid !== qualifiedUid(value)) throw new UserFacingError('The saved invitation points to a different calendar event.');
    return event;
  }
  private occurrences(id: string): OccurrenceRow[] {
    const rows = this.database().prepare('SELECT original_start, original_date, sequence, dtstamp_ms, fingerprint, user_deleted, moved, event_id, superseded FROM local_calendar_invitation_cancellations WHERE invitation_id = ? LIMIT 2001').all(id) as OccurrenceRow[];
    if (rows.length > MAX_CHANGED_MEETINGS || rows.some(row => !Number.isSafeInteger(row.original_start) || (row.original_date !== null && !validLocalDate(row.original_date)) || !Number.isSafeInteger(row.sequence) || row.sequence < 0 || !Number.isSafeInteger(row.dtstamp_ms))) throw new UserFacingError('Saved recurring invitation cancellations are invalid.');
    return rows;
  }
  /** The organizer's version of a changed meeting. Null for a cancelled one. */
  private movedEvent(row: OccurrenceRow | undefined): LocalCalendarEvent | null {
    if (!row?.moved) return null;
    try { const event = JSON.parse(row.moved) as LocalCalendarEvent; return validateEvent(event, event.id, event.updatedAt); }
    catch { throw new UserFacingError('A saved change to a recurring meeting could not be read.'); }
  }
  private metadata(value: StoredInvitation, originalStart?: number): LinkedInvitation {
    const saved = this.linkedEvent(value);
    // The user deleted it: an answer is still about the meeting as its organizer has it now, which an older email may not show.
    const event = saved ?? (originalStart === undefined && value.eventId && !value.seriesCancelled && value.replyTemplate ? this.scheduledEvent(value) : undefined);
    const change = originalStart === undefined ? undefined : this.occurrences(value.id).find(row => row.original_start === originalStart);
    const moved = this.movedEvent(change);
    const base = { id: value.id, accountId: value.accountId, accountEmail: value.accountEmail, uid: value.uid, organizer: value.organizer, ...(value.organizerName ? { organizerName: value.organizerName } : {}),
      response: value.response, sequence: change?.sequence ?? Math.max(0, value.sequence), dtstampMs: change?.dtstamp_ms ?? value.dtstampMs, versionToken: value.versionToken, ...answersOf(value) };
    if (moved) {
      // Shown as the organizer sent it even when it is not on the calendar (deleted here, or replaced by a later update).
      const single = change!.event_id ? this.calendar.getEvent(change!.event_id) : undefined;
      const shown = single ?? moved;
      return { ...base, ...(single ? { eventId: single.parentEventId ?? single.id, calendarId: single.calendarId } : {}), title: shown.title, startMs: shown.startMs, endMs: shown.endMs, timeZone: shown.timeZone, allDay: shown.allDay,
        recurrence: true, cancelled: value.seriesCancelled, occurrenceStartMs: originalStart };
    }
    const actualStart = change?.original_date && event?.allDay ? startOfLocalDate(change.original_date, event.timeZone) : originalStart;
    const actualEnd = actualStart === undefined || !event ? event?.endMs : change?.original_date && event.allDay ? startOfLocalDate(addLocalDays(change.original_date, localDateDifference(event.startDate!, event.endDate!)), event.timeZone) : actualStart + event.endMs - event.startMs;
    const firstShown = saved && originalStart === undefined ? this.calendar.firstStart(saved) : undefined;
    return { ...base, ...(event && firstShown !== undefined && firstShown !== event.startMs ? { firstShownMs: firstShown } : {}),
      ...(saved ? { eventId: saved.id, calendarId: saved.calendarId } : {}), ...(event?.recurrence && originalStart === undefined ? { repeats: event.recurrence } : {}),
      ...(event ? { startMs: actualStart ?? event.startMs, endMs: actualEnd!, timeZone: event.timeZone, allDay: event.allDay } : {}),
      title: event?.title ?? value.title, recurrence: !!event?.recurrence || originalStart !== undefined, cancelled: value.seriesCancelled || !!change, ...(originalStart === undefined ? {} : { occurrenceStartMs: actualStart }) };
  }

  lookup(request: LocalCalendarInvitationEmailRequest): LinkedInvitation | null {
    validIdentifier(request?.accountId, 'account'); validIdentifier(request?.emailId, 'email');
    const row = this.database().prepare('SELECT invitation_id, original_start FROM local_calendar_invitation_emails WHERE account_id = ? AND email_id = ?').get(request.accountId, request.emailId) as SourceRow | undefined;
    if (!row) return null;
    if (row.original_start !== null && !Number.isSafeInteger(row.original_start)) throw new UserFacingError('The saved invitation occurrence link is invalid.');
    const value = this.byId(row.invitation_id);
    if (!value || value.accountId !== request.accountId) throw new UserFacingError('The saved invitation link is invalid.');
    return this.metadata(value, row.original_start ?? undefined);
  }

  /** Every event that came from a mail invitation, by event id, with the organizer's latest email about it. */
  eventSources(): Map<string, InvitationSource> {
    const rows = this.database().prepare(`SELECT i.*, e.email_id, e.original_start, e.sequence, e.dtstamp_ms, e.rowid AS position, o.event_id, o.original_date, o.superseded, o.original_start IS NOT NULL AND o.moved IS NULL AS taken_off, o.sequence AS change_sequence, o.dtstamp_ms AS change_dtstamp_ms
      FROM local_calendar_invitation_emails e JOIN local_calendar_invitations i ON i.id = e.invitation_id AND i.account_id = e.account_id
      LEFT JOIN local_calendar_invitation_cancellations o ON o.invitation_id = e.invitation_id AND o.original_start = e.original_start`).all() as EmailRow[];
    const values = new Map<string, StoredInvitation | undefined>();
    for (const row of rows) if (!values.has(row.id)) {
      // One damaged record must not hide every other meeting.
      try { values.set(row.id, this.decode(row)); } catch { values.set(row.id, undefined); }
    }
    const sources = new Map<string, InvitationSource>();
    const unsure = new Map<StoredInvitation, Map<number, string>>();
    for (const { row, value } of inOrderOfRevision(rows, values)) {
      const change = value.unreadChange;
      const source: InvitationSource = { accountId: value.accountId, emailId: row.email_id, organizer: value.organizer, ...(value.organizerName ? { organizerName: value.organizerName } : {}), response: value.response, ...answersOf(value),
        ...(value.seriesCancelled || (row.event_id && row.taken_off) ? { cancelled: true as const } : {}),
        ...(change ? { unreadChange: { emailId: change.emailId, single: change.single, ...(change.startMs === undefined ? {} : { startMs: change.startMs }) } } : {}) };
      // An email about one changed meeting is that meeting's; the series keeps its own.
      if (row.event_id) sources.set(row.event_id, source);
      else if (value.eventId) sources.set(value.eventId, source);
      if (row.superseded === UNSURE) {
        if (!unsure.has(value)) unsure.set(value, new Map());
        unsure.get(value)!.set(row.original_date ? startOfLocalDate(row.original_date, value.replyTimeZone ?? 'UTC') : row.original_start!, row.email_id);
      }
    }
    // Changes that may or may not still hold: the meeting is shown as the series has it, and says so.
    for (const [value, changes] of unsure) {
      const source = value.eventId ? sources.get(value.eventId) : undefined;
      if (!source) continue;
      const [startMs, emailId] = [...changes].at(-1)!;
      const stored = value.unreadChange;
      source.unreadChange = stored || changes.size > 1 ? { emailId: stored?.emailId ?? emailId, single: stored?.single ?? true } : { emailId, single: true, startMs };
    }
    return sources;
  }

  /**
   * Applies one invitation email. An email it must refuse leaves the calendar as
   * it was, but a refusal of the organizer's own change to a saved meeting is
   * remembered on that meeting (`marked` on the error), so its old time is not
   * shown as if it were certain.
   */
  ingest(input: LocalCalendarInvitationIngestInput): LocalCalendarInvitationIngestResult {
    try { return this.apply(input); }
    catch (error) {
      if (error instanceof CalendarInvitationValidationError && error.change) error.marked = this.markUnreadChange(input, error.change);
      throw error;
    }
  }

  /** Notes that this email changed a saved meeting in a way the app could not apply. False when it says nothing new about one. */
  private markUnreadChange(input: LocalCalendarInvitationIngestInput, change: RefusedInvitationChange): boolean {
    const db = this.database();
    return db.transaction(() => {
      const current = this.decode(db.prepare('SELECT * FROM local_calendar_invitations WHERE account_id = ? AND organizer = ? AND uid = ?').get(input.accountId, change.organizer, change.uid) as InvitationRow | undefined);
      const event = current && this.linkedEvent(current);
      if (!current || !event || current.seriesCancelled || current.unreadChange?.emailId === input.emailId) return false;
      if (current.unreadChange && compare(change, current.unreadChange) < 0) return false;
      const start = change.startMs;
      let known = false;
      try {
        known = start !== undefined && isMeetingOf(event, start);
        // Older than the series: it only matters where that update left the one meeting as this email has it.
        if (compare(change, current) < 0 && (!known || this.standingOf(current, change, start!, true, new Set(this.scheduledEvent(current).excludedStarts), () => false) === REPLACED)) return false;
      } catch (error) { if (calendarRefusalCode(error) !== 'SERIES_TOO_LONG') throw error; }
      // The organizer has since said, in an email the app could read, how this meeting is.
      if (known && this.occurrences(current.id).some(row => startOf(row, event) === start && compare(change, revisionOf(row)) <= 0)) return false;
      current.unreadChange = { emailId: input.emailId, sequence: change.sequence, dtstampMs: change.dtstampMs, single: change.single, ...(known ? { startMs: change.startMs } : {}) };
      this.write(current);
      return true;
    })();
  }

  private apply(input: LocalCalendarInvitationIngestInput): LocalCalendarInvitationIngestResult {
    validIdentifier(input?.accountId, 'account'); validIdentifier(input?.emailId, 'email');
    const calendars = this.calendar.getCalendars();
    const preferences = this.calendar.getPreferences();
    const preferredCalendar = calendars.find(value => value.isDefault) ?? calendars[0];
    const reading: Reading = { input, budget: { remaining: EMAIL_WORK_LIMIT } };
    const parsed = parseIncomingCalendarInvitation({ ...input, calendarId: preferredCalendar?.id ?? 'pending-invitation', timeZone: preferences.timeZone, now: this.clock(), budget: reading.budget });
    const db = this.database();
    let current = this.decode(db.prepare('SELECT * FROM local_calendar_invitations WHERE account_id = ? AND organizer = ? AND uid = ?').get(input.accountId, parsed.organizer, parsed.uid) as InvitationRow | undefined);
    if (current && current.accountEmail !== parsed.accountEmail) throw new CalendarInvitationValidationError('This account identity has changed. Reconnect the original invitation account.', undefined, 'IDENTITY_CHANGED');
    if (!parsed.addressed && !current) throw new CalendarInvitationValidationError('An unknown cancellation must identify this account as an attendee.', undefined, 'NOT_AN_ATTENDEE');
    const source = db.prepare('SELECT invitation_id, original_start FROM local_calendar_invitation_emails WHERE account_id = ? AND email_id = ?').get(input.accountId, input.emailId) as SourceRow | undefined;
    const existingEvent = current ? this.linkedEvent(current) : undefined;
    // DATE recurrence identifiers use the invitation series' own zone, never the display zone.
    const invitation = parsed.recurrenceStartMs !== undefined && existingEvent && existingEvent.timeZone !== preferences.timeZone
      ? parseIncomingCalendarInvitation({ ...input, calendarId: existingEvent.calendarId, timeZone: existingEvent.timeZone, now: this.clock(), budget: reading.budget }) : parsed;
    const sourceStart = current && invitation.recurrenceStartMs !== undefined ? this.storageStart(current, { startMs: invitation.recurrenceStartMs, date: invitation.recurrenceDate }) : invitation.recurrenceStartMs;
    if (source && (source.invitation_id !== current?.id || (source.original_start ?? undefined) !== sourceStart)) throw new CalendarInvitationValidationError('A saved email cannot change its invitation identity.', undefined, 'IDENTITY_CHANGED');
    current ??= { id: randomUUID(), accountId: input.accountId, accountEmail: invitation.accountEmail, organizer: invitation.organizer, ...(invitation.organizerName ? { organizerName: invitation.organizerName } : {}), uid: invitation.uid, title: invitation.event?.title ?? 'Meeting invitation', response: 'needs-action', seriesCancelled: false, sequence: -1, dtstampMs: 0, versionToken: randomUUID(), fingerprint: '', replyTemplate: '', method: null };
    const place = db.transaction((): LocalCalendarInvitationIngestResult => {
      let status: LocalCalendarInvitationIngestResult['status'];
      let event: LocalCalendarEvent | undefined;
      // This very email could not be used before. (One that waits for its series was read, and still waits.)
      if (current!.unreadChange?.emailId === input.emailId && !current!.unreadChange.waiting) delete current!.unreadChange;
      // The user deleted this meeting while the app could not read this older email.
      if (input.reread && invitation.method === 'REQUEST' && invitation.recurrenceStartMs === undefined && current!.eventId && !existingEvent) status = 'stale';
      else if (invitation.recurrenceStartMs !== undefined) {
        ({ status, event } = this.applyOccurrence(current!, { startMs: invitation.recurrenceStartMs, ...(invitation.recurrenceDate ? { date: invitation.recurrenceDate } : {}), sequence: invitation.sequence, dtstampMs: invitation.dtstampMs, ...(invitation.event ? { event: invitation.event } : {}) }, invitation.fingerprint, reading, preferredCalendar?.id));
      } else ({ status, event } = this.applyMaster(current!, invitation, existingEvent, preferredCalendar?.id, reading));
      this.write(current!);
      db.prepare('INSERT INTO local_calendar_invitation_emails(account_id, email_id, invitation_id, original_start, sequence, dtstamp_ms) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(account_id, email_id) DO UPDATE SET sequence=excluded.sequence, dtstamp_ms=excluded.dtstamp_ms')
        .run(input.accountId, input.emailId, current!.id, sourceStart ?? null, invitation.sequence, invitation.dtstampMs);
      return { status, invitation: this.metadata(current!, sourceStart), ...(event ? { event } : {}) };
    });
    try { return place(); }
    catch (error) {
      // Refused by the calendar, not the reader. It will be no different next time, and the saved meeting may be out of date.
      if (!isUserFacingError(error) || !FINAL_REFUSALS.has(calendarRefusalCode(error)) || (error instanceof CalendarInvitationValidationError && error.change)) throw error;
      const { uid, organizer, sequence, dtstampMs, recurrenceStartMs: startMs } = invitation;
      throw new CalendarInvitationValidationError(error.message, { uid, organizer, sequence, dtstampMs, single: startMs !== undefined, ...(startMs === undefined ? {} : { startMs }) }, calendarRefusalCode(error));
    }
  }

  /** The key a change to one meeting is saved under. A whole-day one is told by its date: its instant depends on the zone it was read in. */
  private storageStart(current: StoredInvitation, change: { startMs: number; date?: string }): number {
    return change.date ? this.occurrences(current.id).find(row => row.original_date === change.date)?.original_start ?? change.startMs : change.startMs;
  }

  /** Whether an organizer's word on one meeting is older than, or the same as, what is saved about it. */
  private occurrenceSettled(previous: OccurrenceRow | undefined, incoming: Revision, fingerprint: string): OccurrenceOutcome['status'] | undefined {
    const order = previous ? compare(incoming, revisionOf(previous)) : 1;
    return order < 0 ? 'stale' : order > 0 ? undefined : previous!.fingerprint === fingerprint ? 'unchanged' : 'stale';
  }

  private saveOccurrence(invitationId: string, row: Omit<OccurrenceRow, 'superseded'>): void {
    this.database().prepare(`INSERT INTO local_calendar_invitation_cancellations(invitation_id, original_start, original_date, sequence, dtstamp_ms, fingerprint, user_deleted, moved, event_id, superseded) VALUES (@invitation_id, @original_start, @original_date, @sequence, @dtstamp_ms, @fingerprint, @user_deleted, @moved, @event_id, 0)
      ON CONFLICT(invitation_id, original_start) DO UPDATE SET original_date=excluded.original_date, sequence=excluded.sequence, dtstamp_ms=excluded.dtstamp_ms, fingerprint=excluded.fingerprint, user_deleted=excluded.user_deleted, moved=excluded.moved, event_id=excluded.event_id, superseded=0`).run({ ...row, invitation_id: invitationId });
  }

  /** Whether the user, not the organizer, took this meeting off the calendar. */
  private deletedByUser(current: StoredInvitation, event: LocalCalendarEvent | undefined, startMs: number, previous: OccurrenceRow | undefined, events: Map<string, LocalCalendarEvent>, reading: Reading): boolean {
    if (previous?.user_deleted === 1) return true;
    // Cancelled by the organizer, and not since brought back: it is gone by their hand.
    if (previous && previous.moved === null && (!event || compare(revisionOf(previous), current) >= 0)) return false;
    // Off the calendar although the organizer did not leave it out, or although their changed meeting stood in its place.
    if (event) return isOff(event, startMs, singlesOf(event, events)) && (!this.organizersSeries(current, reading)?.excludedStarts?.includes(startMs) || (!!previous && shownSingleGone(previous, events)));
    return !!previous?.event_id && !events.has(previous.event_id);
  }

  private applyOccurrence(current: StoredInvitation, change: IncomingOccurrenceChange, fingerprint: string, reading: Reading, preferredCalendarId: string | undefined): OccurrenceOutcome {
    if (current.seriesCancelled) return { status: 'stale' };
    const storageStart = this.storageStart(current, change);
    const settled = this.occurrenceSettled(this.occurrences(current.id).find(value => value.original_start === storageStart), change, fingerprint);
    if (settled) return { status: settled };
    if (compare(change, current) < 0) {
      const outcome = this.applyOlder(current, [change], fingerprint, reading);
      const meeting = outcome.event && this.calendar.getOccurrence(outcome.event.id, change.startMs);
      return meeting ? { ...outcome, event: meeting } : outcome;
    }
    return change.event ? this.changeOccurrence(current, change, change.event, fingerprint, storageStart, reading, preferredCalendarId) : this.cancelOccurrence(current, change, fingerprint, storageStart, reading);
  }

  /** The series as its organizer last sent it, the dates they left out of it (EXDATE) included. Read once for an email. */
  private organizersSeries(current: StoredInvitation, reading: Reading): LocalCalendarEvent | undefined {
    if (!current.replyTemplate) return undefined;
    return reading.series ??= this.scheduledEvent(current, reading.budget);
  }

  /**
   * How a change to one meeting stands against the series on the calendar.
   *
   * Organizers send a new title or guest for the whole series without the
   * meetings they moved, so a newer series alone does not take a move back. New
   * times do, and so does a series that comes with its own list of changed
   * meetings, or leaves the date out. The answer rests only on what the
   * versions said, never on which was read first: mail is read newest first
   * when an account is added.
   */
  private standingOf(current: StoredInvitation, change: Revision, startMs: number, belongs: boolean, leftOut: ReadonlySet<number>, unmoved: () => boolean): Standing {
    if (compare(change, current) >= 0) return HOLDS;
    const restored = current.restored?.[startMs];
    if (!belongs || leftOut.has(startMs) || (current.listedAt && compare(change, current.listedAt) < 0) || (restored && compare(change, restored) < 0)) return REPLACED;
    // New times raise SEQUENCE, so a change made at or after the present times were set is to these times.
    if (change.sequence >= (current.timesSince ?? current.sequence)) return HOLDS;
    return current.otherTimesAt === undefined && !unmoved() ? UNSURE : REPLACED;
  }

  /** Everything the organizer said about single meetings, set against this version of the series in one look at it. */
  private settle(current: StoredInvitation, series: LocalCalendarEvent, reading: Reading): SettledRow[] {
    const rows = this.occurrences(current.id);
    const starts = rows.map(row => startOf(row, series));
    const meetings = meetingsAt(series, starts, reading.budget);
    const leftOut = new Set(series.excludedStarts);
    return rows.map((row, index) => {
      const startMs = starts[index]!;
      const belongs = meetings.has(startMs);
      // A later version of the series says by itself which dates are off.
      if (row.moved === null) return { row, startMs, belongs, standing: compare(revisionOf(row), current) >= 0 ? HOLDS : REPLACED };
      return { row, startMs, belongs, standing: this.standingOf(current, revisionOf(row), startMs, belongs, leftOut, () => sameTimeInSeries(series, startMs, inZoneOf(series, this.movedEvent(row)!))) };
    });
  }

  /**
   * The organizer's word from before the version on the calendar, or a second
   * email of that version: a change to one meeting, or the series (`older`)
   * with the changes in it. It can still say something new, and what is on the
   * calendar afterwards is what reading them in the order they were sent gives.
   */
  private applyOlder(current: StoredInvitation, changes: IncomingOccurrenceChange[], fingerprint: string, reading: Reading, older?: ParsedIncomingCalendarInvitation): OccurrenceOutcome {
    const event = this.linkedEvent(current);
    const series = this.organizersSeries(current, reading);
    if (!event || !series || current.seriesCancelled) return { status: 'stale' };
    // What the calendar shows for a row; nothing for one that changes nothing.
    const shows = (row: OccurrenceRow, standing: number) => standing === REPLACED || row.user_deleted === 1 ? '' : `${standing}:${row.moved === null ? '' : `${row.sequence}:${row.dtstamp_ms}`}`;
    const before = new Map(this.occurrences(current.id).map(row => [row.original_start, shows(row, row.moved === null && compare(revisionOf(row), current) < 0 ? REPLACED : row.superseded)]));
    if (older) learnFromOlder(current, older, series);
    this.saveChanges(current, changes, fingerprint, event, this.calendar.getEvents(), reading);
    const settled = this.settle(current, series, reading);
    if (settled.every(({ row, standing }) => shows(row, standing) === (before.get(row.original_start) ?? ''))) {
      const stand = this.database().prepare('UPDATE local_calendar_invitation_cancellations SET superseded=? WHERE invitation_id=? AND original_start=?');
      for (const { row, standing } of settled) if (row.moved !== null && row.superseded !== standing) stand.run(standing, current.id, row.original_start);
      const mark = JSON.stringify(current.unreadChange);
      this.settleMark(current, series, settled.filter(isWaiting).map(item => item.row), reading);
      return { status: JSON.stringify(current.unreadChange) === mark ? 'stale' : 'updated' };
    }
    const placed = this.placeSeries(current, series, { event, series, revision: current, declined: current.response === 'declined' || event.status === 'cancelled' }, event.calendarId, false, reading, settled);
    current.versionToken = randomUUID();
    return { status: 'updated', event: placed };
  }

  private cancelOccurrence(current: StoredInvitation, incoming: IncomingOccurrenceChange, fingerprint: string, storageStart: number, reading: Reading): OccurrenceOutcome {
    const start = incoming.startMs;
    const saved = this.occurrences(current.id);
    const previous = saved.find(value => value.original_start === storageStart);
    const event = this.linkedEvent(current);
    if (event && !isMeetingOf(event, start, reading.budget)) throw new CalendarInvitationValidationError('The cancelled occurrence does not belong to this recurring invitation.', { uid: current.uid, organizer: current.organizer, sequence: incoming.sequence, dtstampMs: incoming.dtstampMs, single: true }, 'NOT_IN_SERIES');
    if (!previous && saved.length >= MAX_CHANGED_MEETINGS) throw tooManyChanges();
    const userDeleted = this.deletedByUser(current, event, start, previous, this.calendar.getEvents(), reading);
    // Without its series the meeting is an event of its own, cancelled like any other.
    const alone = !event && previous?.event_id ? this.calendar.getEvent(previous.event_id) : undefined;
    if (event) this.calendar.deleteEvent({ id: event.id, scope: 'occurrence', occurrenceStartMs: start });
    const [cancelled] = alone ? this.calendar.cancelEvents([alone]) : [];
    this.saveOccurrence(current.id, { original_start: storageStart, original_date: incoming.date ?? null, sequence: incoming.sequence, dtstamp_ms: incoming.dtstampMs, fingerprint, user_deleted: userDeleted ? 1 : 0, moved: null, event_id: alone ? alone.id : null });
    current.versionToken = randomUUID();
    const result = event ? this.calendar.getEvent(event.id)! : cancelled;
    return { status: 'cancelled', ...(result ? { event: result } : {}) };
  }

  /** The organizer moved or otherwise changed one meeting of a series: it is kept apart from the others, as they sent it. */
  private changeOccurrence(current: StoredInvitation, change: IncomingOccurrenceChange, meeting: LocalCalendarEvent, fingerprint: string, storageStart: number, reading: Reading, preferredCalendarId: string | undefined): OccurrenceOutcome {
    const saved = this.occurrences(current.id);
    const previous = saved.find(value => value.original_start === storageStart);
    const event = this.linkedEvent(current);
    const belongs = !!event && isMeetingOf(event, change.startMs, reading.budget);
    const userDeleted = this.deletedByUser(current, event, change.startMs, previous, this.calendar.getEvents(), reading);
    if (!previous && saved.length >= MAX_CHANGED_MEETINGS) throw tooManyChanges();
    const row = { original_start: storageStart, original_date: change.date ?? null, sequence: change.sequence, dtstamp_ms: change.dtstampMs, fingerprint, user_deleted: userDeleted ? 1 : 0, moved: JSON.stringify(meeting), event_id: previous?.event_id ?? null };
    let shown: LocalCalendarEvent | undefined;
    let status: OccurrenceOutcome['status'] = 'stale';
    if (belongs && !userDeleted) {
      const own = this.calendar.getOccurrence(event!.id, change.startMs);
      shown = this.calendar.saveEvent({ ...changedMeeting(current, change.startMs, meeting, event!, own), id: event!.id, scope: 'occurrence', occurrenceStartMs: change.startMs });
      status = 'updated';
    } else if (event && !belongs) {
      // Of a version of the series that has not reached us. Kept for it; until then no meeting of this one is certain.
      if (!current.unreadChange || compare(change, current.unreadChange) >= 0) current.unreadChange = { emailId: reading.input.emailId, sequence: change.sequence, dtstampMs: change.dtstampMs, single: true, waiting: true };
      status = 'updated';
    } else if (!event && !current.eventId && !userDeleted) {
      // Invited to this one meeting only, or its series is still to come.
      const alone = previous?.event_id ? this.calendar.getEvent(previous.event_id) : undefined;
      const calendarId = alone?.calendarId ?? this.homeCalendar(current, preferredCalendarId);
      const state = participationState(current.response);
      shown = this.calendar.applyInvitationSeries({ eventId: alone?.id, uid: aloneUid(current, storageStart), event: { ...meeting, calendarId, ...(alone ? personalFields(alone) : {}), ...state,
        busy: alone && alone.status !== 'cancelled' ? alone.busy : state.busy, reminderMinutes: this.reminderFor(current, meeting, alone?.reminderMinutes ?? null, reading.input.organizerKnown === true) } });
      current.calendarId = calendarId;
      status = alone ? 'updated' : 'added';
    }
    this.saveOccurrence(current.id, { ...row, event_id: shown?.id ?? row.event_id });
    if (shown && current.unreadChange?.startMs === change.startMs && compare(change, current.unreadChange) >= 0) delete current.unreadChange;
    current.versionToken = randomUUID();
    return { status, ...(shown ? { event: shown } : {}) };
  }

  private applyMaster(current: StoredInvitation, incoming: ParsedIncomingCalendarInvitation, existingEvent: LocalCalendarEvent | undefined, preferredCalendarId: string | undefined, reading: Reading): OccurrenceOutcome {
    const order = compare(incoming, current);
    if (order === 0 && incoming.method === current.method && incoming.fingerprint === current.fingerprint) return { status: 'unchanged' };
    // The series itself is not news then, but a change to one of its meetings beside it can be.
    if (order < 0 || (order === 0 && incoming.method !== 'CANCEL')) return incoming.method === 'CANCEL' ? { status: 'stale' } : this.applyOlder(current, incoming.changes ?? [], incoming.fingerprint, reading, incoming);
    if (order === 0 && current.method === 'CANCEL') return { status: 'stale' };
    let event: LocalCalendarEvent | undefined;
    const hadEvent = !!current.eventId;
    const { sequence, dtstampMs } = current;
    // An answer to the version before this one will not be sent: `assertResponseDelivery` refuses it.
    const received = () => { delete current.unsentAnswer; return Object.assign(current, { sequence: incoming.sequence, dtstampMs: incoming.dtstampMs, method: incoming.method, fingerprint: incoming.fingerprint, versionToken: randomUUID(), ...(incoming.organizerName ? { organizerName: incoming.organizerName } : {}) }); };
    if (incoming.method === 'CANCEL') {
      if (existingEvent) event = this.calendar.updateSeries(existingEvent.id, () => ({ status: 'cancelled', busy: false }));
      // Meetings of it that were sent to us on their own.
      else event = this.calendar.cancelEvents(meetingsAlone(this.occurrences(current.id), this.calendar.getEvents()).values()).at(-1);
      current.seriesCancelled = true;
      delete current.unreadChange;
      received();
    } else {
      const calendarId = existingEvent?.calendarId ?? this.homeCalendar(current, preferredCalendarId);
      const value = incoming.event!;
      if (!existingEvent) current.reminderSettled = false;
      const declined = current.response === 'declined' || existingEvent?.status === 'cancelled';
      const scheduled = this.organizersSeries(current, reading);
      if (incoming.sequence > current.sequence && scheduled && scheduleIdentity(scheduled) !== scheduleIdentity(value)) {
        if (current.response !== 'needs-action') current.answerBeforeChange = current.response;
        // The user gave it to the old time, and it will not be sent now.
        if (current.unsentAnswer) current.unsentBeforeChange = current.unsentAnswer;
        current.response = 'needs-action';
      }
      this.saveChanges(current, incoming.changes ?? [], incoming.fingerprint, existingEvent, this.calendar.getEvents(), reading);
      if (scheduled && sameTimes(scheduled, value)) current.timesSince ??= sequence;
      else { current.timesSince = incoming.sequence; if (scheduled) current.otherTimesAt = sequence; else delete current.otherTimesAt; }
      noteRestored(current, scheduled, { sequence, dtstampMs }, value);
      if (incoming.changes) current.listedAt = { sequence: incoming.sequence, dtstampMs: incoming.dtstampMs };
      received();
      event = this.placeSeries(current, value, { event: existingEvent, series: scheduled, revision: { sequence, dtstampMs }, declined }, calendarId, reading.input.organizerKnown === true, reading);
      Object.assign(current, { eventId: event.id, calendarId: event.calendarId, title: event.title, seriesCancelled: false, replyTemplate: incoming.replyTemplate, replyTimeZone: value.timeZone, datesLeftOut: true });
    }
    return { status: incoming.method === 'CANCEL' ? 'cancelled' : hadEvent ? 'updated' : 'added', ...(event ? { event } : {}) };
  }

  /**
   * Puts the series on the calendar as its organizer has it (`value`), with
   * what they said about single meetings of it and what the user set. `was` is
   * how it stood until now. The calendar is read once and all meetings are
   * looked up together: an update can list hundreds of them.
   */
  private placeSeries(current: StoredInvitation, value: LocalCalendarEvent, was: { event?: LocalCalendarEvent; series?: LocalCalendarEvent; revision: Revision; declined: boolean }, calendarId: string, organizerKnown: boolean, reading: Reading, settled = this.settle(current, value, reading)): LocalCalendarEvent {
    const before = was.event;
    const events = this.calendar.getEvents();
    const alone = meetingsAlone(settled.map(item => item.row), events);
    const singles = before && singlesOf(before, events);
    const state = participationState(current.response);
    const series = { ...value, calendarId, ...(before ? personalFields(before) : {}), ...state,
      // "Show as busy" is the user's own choice until they decline.
      busy: state.busy && (before && !was.declined ? before.busy : true),
      reminderMinutes: this.reminderFor(current, value, before?.reminderMinutes ?? null, organizerKnown) };
    const excludedStarts: number[] = [];
    const moved: Array<{ id: string; startMs: number; event: LocalCalendarEventInput }> = [];
    const kept: Array<ReturnType<typeof personalFields> & { id: string; startMs: number }> = [];
    const waiting: OccurrenceRow[] = [];
    const link = this.database().prepare('UPDATE local_calendar_invitation_cancellations SET superseded=?, event_id=?, user_deleted=? WHERE invitation_id=? AND original_start=?');
    for (const { row, startMs, belongs, standing } of settled) {
      if (row.moved === null) { if (belongs && standing === HOLDS) excludedStarts.push(startMs); continue; }
      const single = row.event_id ? alone.get(row.event_id) : undefined;
      let eventId = row.event_id;
      // Deleted here while it stood alone, or before the organizer changed it.
      const deleted = row.user_deleted === 1 || (!current.eventId && !!eventId && !single) || (!!before && shownSingleGone(row, events) && isOff(before, startOf(row, before), singles!));
      if (deleted) { if (belongs) excludedStarts.push(startMs); }
      else if (standing !== HOLDS) {
        eventId = null;
        // Back to the series' own time, with the reminder and notes the user gave it.
        if (belongs && single) kept.push({ ...personalFields(single), id: single.id, startMs });
      } else if (!belongs) waiting.push(row);
      else {
        eventId ??= randomUUID();
        moved.push({ id: eventId, startMs, event: changedMeeting(current, startMs, inZoneOf(value, this.movedEvent(row)!), series, single ?? singles?.get(startOf(row, before!))) });
      }
      // Written down: after this update nothing else tells who took it off.
      if (row.superseded !== standing || row.event_id !== eventId || (deleted && row.user_deleted !== 1)) link.run(standing, eventId, deleted ? 1 : row.user_deleted, current.id, row.original_start);
    }
    // Left out of the series by the organizer, unless a newer change of theirs says where that meeting is now.
    const placed = new Set(moved.map(item => item.startMs));
    for (const start of value.excludedStarts ?? []) if (!placed.has(start)) excludedStarts.push(start);
    // A cancellation that a later version of the series had replaced took nothing off: that date is gone by the user's hand.
    const cancelledByOrganizer = before ? [...settled.filter(({ row }) => row.moved === null && row.user_deleted !== 1 && compare(revisionOf(row), was.revision) >= 0).map(({ row }) => startOf(row, before)), ...was.series?.excludedStarts ?? []] : [];
    this.calendar.removeEvents(alone.keys());
    const event = this.calendar.applyInvitationSeries({ eventId: current.eventId, uid: qualifiedUid(current), excludedStarts, cancelledByOrganizer, moved, kept, event: series, budget: reading.budget });
    this.settleMark(current, value, waiting, reading);
    return event;
  }

  /** Where a meeting goes that is not on the calendar: where it was, if that calendar still exists, or the user's default one. */
  private homeCalendar(current: StoredInvitation, preferredCalendarId: string | undefined): string {
    const calendarId = calendarsContain(this.calendar, current.calendarId) ?? preferredCalendarId;
    if (!calendarId) throw new UserFacingError('Create a local calendar before adding meeting invitations.');
    return calendarId;
  }

  /**
   * Puts a meeting the user deleted back on the calendar, as its organizer has
   * it now: the user is about to answer that they are coming. It starts anew,
   * so what they had deleted or set on it before does not come back.
   */
  private putBack(current: StoredInvitation): void {
    const db = this.database();
    const email = db.prepare('SELECT email_id FROM local_calendar_invitation_emails WHERE invitation_id=? AND original_start IS NULL ORDER BY sequence DESC, dtstamp_ms DESC, rowid DESC LIMIT 1').get(current.id) as { email_id: string };
    const reading: Reading = { input: { emailId: email.email_id }, budget: { remaining: EMAIL_WORK_LIMIT } };
    db.prepare('UPDATE local_calendar_invitation_cancellations SET user_deleted=0 WHERE invitation_id=?').run(current.id);
    current.reminderSettled = false;
    const calendars = this.calendar.getCalendars();
    const event = this.placeSeries(current, this.scheduledEvent(current, reading.budget), { revision: current, declined: false }, this.homeCalendar(current, (calendars.find(value => value.isDefault) ?? calendars[0])?.id), false, reading);
    current.calendarId = event.calendarId;
  }

  /** What is still uncertain about the series now that `value` is on the calendar. */
  private settleMark(current: StoredInvitation, value: LocalCalendarEvent, waiting: OccurrenceRow[], reading: Reading): void {
    const mark = current.unreadChange;
    if (mark && (mark.waiting ? !waiting.length : mark.startMs === undefined ? compare(current, mark) >= 0
      : this.standingOf(current, mark, mark.startMs, isMeetingOf(value, mark.startMs, reading.budget), new Set(value.excludedStarts), () => false) === REPLACED)) delete current.unreadChange;
    // Changes to a version of the series that has not reached us: until it does, no meeting of this one is certain.
    const latest = waiting.sort((a, b) => compare(revisionOf(a), revisionOf(b))).at(-1);
    if (!latest || current.unreadChange) return;
    const email = this.database().prepare('SELECT email_id FROM local_calendar_invitation_emails WHERE invitation_id=? AND original_start=? ORDER BY sequence DESC, dtstamp_ms DESC, rowid DESC LIMIT 1').get(current.id, latest.original_start) as { email_id: string } | undefined;
    current.unreadChange = { emailId: email?.email_id ?? reading.input.emailId, ...revisionOf(latest), single: true, waiting: true };
  }

  /** Saves what an email says about single meetings, where it is news. Placing the series then shows them. */
  private saveChanges(current: StoredInvitation, changes: IncomingOccurrenceChange[], fingerprint: string, existingEvent: LocalCalendarEvent | undefined, events: Map<string, LocalCalendarEvent>, reading: Reading): void {
    if (!changes.length) return;
    const saved = this.occurrences(current.id);
    if (saved.length + changes.length > MAX_CHANGED_MEETINGS) throw tooManyChanges();
    for (const change of changes) {
      const previous = saved.find(row => change.date ? row.original_date === change.date : row.original_start === change.startMs);
      if (this.occurrenceSettled(previous, change, fingerprint)) continue;
      const inSaved = change.date && existingEvent?.allDay ? startOfLocalDate(change.date, existingEvent.timeZone) : change.startMs;
      // A series the user deleted and the organizer sends again starts anew.
      const userDeleted = (existingEvent || !current.eventId) && this.deletedByUser(current, existingEvent, inSaved, previous, events, reading);
      this.saveOccurrence(current.id, { original_start: previous?.original_start ?? change.startMs, original_date: change.date ?? null, sequence: change.sequence, dtstamp_ms: change.dtstampMs, fingerprint, user_deleted: userDeleted ? 1 : 0, moved: change.event ? JSON.stringify(change.event) : null, event_id: change.event ? previous?.event_id ?? null : null });
    }
  }

  /**
   * Saves what the user may change on a meeting somebody else organizes: its
   * reminder, its calendar, "show as busy" and their private notes. The rest
   * stays as the organizer sent it, whatever the window asked for: a changed
   * time here would only be wrong, the organizer never hears of it. Undefined
   * when the event did not come from an invitation.
   */
  saveInvitedEvent(input: LocalCalendarEventInput): LocalCalendarEvent | undefined {
    if (typeof input?.id !== 'string' || !input.id) return undefined;
    const db = this.database();
    return db.transaction(() => {
      const selected = this.calendar.getEvent(input.id!);
      const master = selected?.parentEventId ? this.calendar.getEvent(selected.parentEventId) : selected;
      const current = master && this.byEvent(master.id);
      if (!master || !current) return undefined;
      const personal = { reminderMinutes: input.reminderMinutes, busy: input.busy, privateNotes: input.privateNotes };
      const start = input.occurrenceStartMs ?? selected!.originalStartMs;
      let saved: LocalCalendarEvent;
      if (input.scope === 'occurrence' && master.recurrence) {
        const meeting = Number.isSafeInteger(start) ? this.calendar.occurrenceOf(master, start!) : undefined;
        if (!meeting) throw new UserFacingError('This occurrence does not belong to the series.');
        saved = this.calendar.saveEvent({ ...meeting, ...personal, id: master.id, calendarId: input.calendarId, scope: 'occurrence', occurrenceStartMs: start });
      } else {
        // A single meeting that still reads like its series follows it; one the user set apart keeps its own.
        const own = personalFields(master);
        const follow = <K extends keyof typeof personal>(event: LocalCalendarEvent, key: K) => event.id === master.id || event[key] === own[key] ? personal[key] : event[key];
        saved = this.calendar.updateSeries(master.id, event => ({ calendarId: input.calendarId,
          reminderMinutes: follow(event, 'reminderMinutes') as number | null, busy: follow(event, 'busy') as boolean, privateNotes: follow(event, 'privateNotes') as string | undefined }));
      }
      current.reminderSettled = true; current.calendarId = saved.calendarId; this.write(current);
      return saved;
    })();
  }

  /**
   * The reminder a meeting gets by itself: the user's default, once, when they
   * accepted it or know its organizer. An invitation from a stranger gets none.
   * A reminder the user set, or removed after the default was applied, stays.
   */
  private reminderFor(current: StoredInvitation, event: Pick<LocalCalendarEvent, 'allDay'>, saved: number | null, wanted: boolean): number | null {
    if (current.reminderSettled || (!wanted && current.response !== 'accepted')) return saved;
    current.reminderSettled = true;
    // A default of minutes before midnight says nothing useful about a whole day.
    return saved ?? (event.allDay ? null : defaultReminderMinutes(this.calendar.getPreferences()));
  }

  /**
   * Meetings accepted before there was a default reminder get it now, once. Only
   * those still to come: a past one would never use it. Returns how many got one.
   */
  settleAcceptedReminders(): number { return this.settleReminders(current => current.response === 'accepted'); }

  /**
   * Who invited the user to the meetings that got no reminder because nobody
   * knew the organizer: read before the user's own sent mail was, as on a first
   * sync, or before they first wrote to that person.
   */
  unknownOrganizers(): Array<{ accountId: string; organizer: string }> {
    return this.database().prepare(`SELECT DISTINCT account_id AS accountId, organizer FROM local_calendar_invitations WHERE CASE WHEN json_valid(data) THEN
      json_extract(data, '$.eventId') IS NOT NULL AND COALESCE(json_extract(data, '$.reminderSettled'), 0) = 0 AND COALESCE(json_extract(data, '$.seriesCancelled'), 0) = 0
      AND json_extract(data, '$.response') NOT IN ('accepted', 'declined') END`).all() as Array<{ accountId: string; organizer: string }>;
  }

  /** Meetings to come whose organizer turned out to be known get the default reminder now, once. Returns how many got one. */
  settleKnownOrganizers(known: ReadonlyArray<{ accountId: string; organizer: string }>): number {
    const keys = new Set(known.map(({ accountId, organizer }) => JSON.stringify([accountId, organizer])));
    return this.settleReminders((current, row) => current.response !== 'accepted' && current.response !== 'declined' && keys.has(JSON.stringify([row.account_id, row.organizer])));
  }

  /** Gives the default reminder to the meetings that are `due` one, still to come and without a settled one. */
  private settleReminders(due: (current: StoredInvitation, row: InvitationRow) => boolean): number {
    const db = this.database();
    return db.transaction(() => {
      const events = this.calendar.getEvents();
      const reminders = new Map<string, number>();
      for (const row of db.prepare('SELECT * FROM local_calendar_invitations').all() as InvitationRow[]) {
        let current: StoredInvitation | undefined;
        // One damaged record must not keep every other meeting silent.
        try { current = this.decode(row); } catch { continue; }
        const event = current?.eventId ? events.get(current.eventId) : undefined;
        if (!current || !event || current.reminderSettled || !due(current, row) || current.seriesCancelled || (!event.recurrence && event.endMs <= this.clock())) continue;
        const reminder = this.reminderFor(current, event, event.reminderMinutes, true);
        if (reminder !== null && event.reminderMinutes === null) reminders.set(event.id, reminder);
        this.write(current);
      }
      if (reminders.size) this.calendar.fillReminders(reminders);
      return reminders.size;
    })();
  }

  /**
   * Takes the dates the organizer left out of a series (EXDATE) off the ones
   * saved before the app did so itself: their email will not be read again.
   * Once for each series, and only so many at a time. `done` is false while
   * some are left. Meetings the user or the organizer changed stay as they are.
   */
  applyLeftOutDates(): { changed: number; done: boolean } {
    const db = this.database();
    return db.transaction(() => {
      const rows = db.prepare(`SELECT * FROM local_calendar_invitations WHERE CASE WHEN json_valid(data) THEN json_extract(data, '$.datesLeftOut') IS NULL AND instr(json_extract(data, '$.replyTemplate'), 'EXDATE') > 0 END`).all() as InvitationRow[];
      if (!rows.length) return { changed: 0, done: true };
      const events = this.calendar.getEvents();
      const budget = { remaining: EMAIL_WORK_LIMIT };
      const leaveOut = new Map<string, number[]>();
      let done = true;
      for (const row of rows) {
        let current: StoredInvitation | undefined;
        // One damaged record must not keep the others from being put right.
        try { current = this.decode(row); } catch { continue; }
        const event = current?.eventId ? events.get(current.eventId) : undefined;
        if (!current) continue;
        const whole = budget.remaining === EMAIL_WORK_LIMIT;
        if (event?.recurrence && !current.seriesCancelled) try {
          const known = new Set(event.excludedStarts);
          const starts = this.scheduledEvent(current, budget).excludedStarts ?? [];
          // Only dates the saved series has: its owner may have changed its times by hand in an older version.
          const more = [...meetingsAt(event, starts, budget)].filter(start => !known.has(start));
          if (more.length) leaveOut.set(event.id, more);
        } catch (error) {
          // Its turn comes with the next round. One too long even by itself, or that can no longer be read, stays as it is.
          if (calendarRefusalCode(error) === 'SERIES_TOO_LONG' && !whole) { done = false; break; }
        }
        current.datesLeftOut = true; this.write(current);
      }
      if (leaveOut.size) this.calendar.leaveOut(leaveOut);
      return { changed: leaveOut.size, done };
    })();
  }

  private scheduledEvent(current: StoredInvitation, budget?: LocalCalendarExpansionBudget): LocalCalendarEvent {
    const root = new ICAL.Component(['vcalendar', [], []]);
    root.updatePropertyWithValue('version', '2.0'); root.updatePropertyWithValue('method', 'PUBLISH');
    root.addSubcomponent(new ICAL.Component(ICAL.parse(current.replyTemplate)));
    return parseLocalCalendarIcs(root.toString(), current.calendarId ?? 'invitation', this.clock(), current.replyTimeZone ?? 'UTC', budget)[0]!.event;
  }

  /**
   * The user chose this answer; the email with it is about to go to the Outbox.
   * A newer explicit decision supersedes older queued choices of the same
   * organizer revision. It is the user's answer only once it was sent
   * (`recordDeliveredResponse`). A meeting they had deleted from the calendar is
   * put back for Accept and Tentative; Decline needs none.
   */
  reserveResponseDelivery(request: { invitationId: string; versionToken: string; response: LocalCalendarInvitationResponse }): string {
    validIdentifier(request?.invitationId, 'identifier'); validIdentifier(request?.versionToken, 'version');
    if (!responses.includes(request.response)) throw new CalendarInvitationValidationError('Choose Accept, Tentative or Decline.');
    const db = this.database();
    return db.transaction(() => {
      const current = this.byId(request.invitationId);
      if (!current || current.versionToken !== request.versionToken || current.seriesCancelled || current.method !== 'REQUEST' || !current.eventId) throw new CalendarInvitationValidationError('The invitation changed before this RSVP could be prepared. Review its latest details.');
      if (request.response !== 'declined' && !this.linkedEvent(current)) this.putBack(current);
      const token = randomUUID();
      current.deliveryToken = token; current.unsentAnswer = { response: request.response, deliveryToken: token }; this.write(current);
      return token;
    })();
  }

  /**
   * The mail server took the email with this answer: it counts now, once.
   * Undefined when there is nothing to record: it was recorded before, a newer
   * choice replaced it, or the meeting changed or went while it was on its way.
   * An answer to a time the organizer changed meanwhile is what they last heard.
   */
  recordDeliveredResponse(request: { accountId: string; invitationId: string; deliveryToken: string }): LocalCalendarInvitation | undefined {
    validIdentifier(request?.accountId, 'account'); validIdentifier(request?.invitationId, 'identifier'); validIdentifier(request?.deliveryToken, 'response delivery token');
    const db = this.database();
    return db.transaction(() => {
      const current = this.byId(request.invitationId);
      if (!current || current.accountId !== request.accountId) return undefined;
      if (current.unsentBeforeChange?.deliveryToken === request.deliveryToken) {
        current.answerBeforeChange = current.unsentBeforeChange.response; delete current.unsentBeforeChange; this.write(current);
        return this.metadata(current);
      }
      if (current.unsentAnswer?.deliveryToken !== request.deliveryToken || current.seriesCancelled || !this.stillAnswers(current)) return undefined;
      return this.commitResponse({ invitationId: current.id, versionToken: current.versionToken, response: current.unsentAnswer.response });
    })();
  }

  /** Whether the answer on its way still fits the calendar: "I am coming" to a meeting deleted since does not, Decline does. */
  private stillAnswers(current: StoredInvitation): boolean { return current.unsentAnswer?.response === 'declined' || !!this.linkedEvent(current); }

  /** Recheck durable RSVP intent immediately before SMTP, including after an offline retry. */
  assertResponseDelivery(request: { accountId: string; invitationId: string; sequence: number; dtstampMs: number; deliveryToken: string; organizer: string; accountEmail?: string }): void {
    validIdentifier(request?.accountId, 'account'); validIdentifier(request?.invitationId, 'identifier'); validIdentifier(request?.deliveryToken, 'response delivery token');
    if (!Number.isSafeInteger(request.sequence) || request.sequence < 0 || request.sequence > 2_147_483_647 || !Number.isSafeInteger(request.dtstampMs) || request.dtstampMs < 0) throw new CalendarInvitationValidationError('The queued RSVP has invalid invitation version information. Review the latest invitation before responding again.');
    const current = this.byId(request.invitationId);
    if (!current || current.accountId !== request.accountId) throw new CalendarInvitationValidationError('The queued RSVP does not belong to this account. Review the latest invitation before responding again.');
    if (current.deliveryToken !== request.deliveryToken) throw new CalendarInvitationValidationError('A newer RSVP choice replaced this queued response. Review the latest invitation if you want to respond again.');
    let organizer: string;
    let accountEmail: string | undefined;
    try { organizer = invitationEmailAddress(request.organizer); accountEmail = request.accountEmail === undefined ? undefined : invitationEmailAddress(request.accountEmail); }
    catch { throw new CalendarInvitationValidationError('The queued RSVP sender or organizer identity is invalid.'); }
    if (organizer !== current.organizer || (accountEmail !== undefined && accountEmail !== current.accountEmail)) throw new CalendarInvitationValidationError('The RSVP sender or organizer has changed. Review the latest invitation before responding again.');
    if (current.seriesCancelled || current.method !== 'REQUEST' || current.sequence !== request.sequence || current.dtstampMs !== request.dtstampMs || !this.stillAnswers(current)) throw new CalendarInvitationValidationError('The invitation changed or was cancelled before this RSVP could send. Review its latest details and respond again.');
    const template = new ICAL.Component(ICAL.parse(current.replyTemplate));
    const attendees = template.getAllProperties('attendee').filter(property => {
      const value = property.getFirstValue();
      if (typeof value !== 'string' || !/^mailto:/i.test(value)) return false;
      return invitationEmailAddress(value.slice(7)) === current.accountEmail;
    });
    if (attendees.length !== 1) throw new CalendarInvitationValidationError('The RSVP recipient no longer matches this invitation. Review its latest details.');
  }

  prepareResponse(request: LocalCalendarInvitationResponseRequest): LocalCalendarPreparedInvitationResponse {
    if (!responses.includes(request?.response)) throw new CalendarInvitationValidationError('Choose Accept, Tentative or Decline.');
    const metadata = this.lookup(request);
    if (!metadata) throw new CalendarInvitationValidationError('This email has no linked meeting invitation.');
    const current = this.byId(metadata.id)!;
    if (metadata.cancelled || metadata.occurrenceStartMs !== undefined || !current.eventId || !current.replyTemplate) throw new CalendarInvitationValidationError('This meeting is cancelled or unavailable and cannot receive an RSVP.');
    const template = new ICAL.Component(ICAL.parse(current.replyTemplate));
    const reply = new ICAL.Component(['vcalendar', [], []]);
    reply.updatePropertyWithValue('version', '2.0'); reply.updatePropertyWithValue('prodid', '-//Sarv//Inbox//EN'); reply.updatePropertyWithValue('method', 'REPLY');
    const scheduled = this.scheduledEvent(current);
    const component = new ICAL.Component('vevent');
    for (const name of ['uid', 'summary', 'location']) for (const property of template.getAllProperties(name)) component.addProperty(new ICAL.Property(property.toJSON()));
    // A whole-series REPLY identifies an existing schedule by UID; it does not
    // redefine RRULE. Exact UTC times therefore need no VTIMEZONE component.
    const dateTime = (ms: number, date?: string) => scheduled.allDay ? ICAL.Time.fromDateString(date!) : ICAL.Time.fromJSDate(new Date(ms), true);
    component.updatePropertyWithValue('dtstart', dateTime(scheduled.startMs, scheduled.startDate));
    component.updatePropertyWithValue('dtend', dateTime(scheduled.endMs, scheduled.endDate));
    component.updatePropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(this.clock()), true));
    component.updatePropertyWithValue('sequence', current.sequence);
    component.updatePropertyWithValue('organizer', `mailto:${current.organizer}`);
    const attendee = new ICAL.Property('attendee'); attendee.setValue(`mailto:${current.accountEmail}`); attendee.setParameter('partstat', request.response.toUpperCase()); attendee.setParameter('rsvp', 'FALSE'); component.addProperty(attendee);
    reply.addSubcomponent(component);
    const title = current.title.replace(/[\r\n]+/g, ' ');
    return { invitation: metadata, invitationId: current.id, accountId: current.accountId, accountEmail: current.accountEmail, organizer: current.organizer, subject: `${request.response === 'accepted' ? 'Accepted' : request.response === 'declined' ? 'Declined' : 'Tentative'}: ${title}`, replyIcs: `${reply.toString()}\r\n`, response: request.response, versionToken: current.versionToken };
  }

  commitResponse(request: { invitationId: string; versionToken: string; response: LocalCalendarInvitationResponse }): LocalCalendarInvitation {
    validIdentifier(request?.invitationId, 'identifier'); validIdentifier(request?.versionToken, 'version');
    if (!responses.includes(request.response)) throw new CalendarInvitationValidationError('Choose Accept, Tentative or Decline.');
    const db = this.database();
    return db.transaction(() => {
      const current = this.byId(request.invitationId);
      if (!current || current.versionToken !== request.versionToken || current.seriesCancelled || !current.eventId) throw new CalendarInvitationValidationError('The invitation changed before the RSVP was saved. Review its latest details.');
      const event = this.linkedEvent(current);
      if (!event && request.response !== 'declined') throw new CalendarInvitationValidationError('This meeting is no longer on the calendar.');
      const wasDeclined = current.response === 'declined';
      current.response = request.response;
      if (event) {
        const state = participationState(request.response);
        const reminder = this.reminderFor(current, event, event.reminderMinutes, false);
        // The answer is for every meeting of the series, the ones kept apart from it included.
        this.calendar.updateSeries(event.id, item => ({ status: state.status, busy: state.busy && (wasDeclined || item.busy),
          reminderMinutes: item.reminderMinutes ?? (event.reminderMinutes === null && !item.allDay ? reminder : null) }));
      }
      delete current.unsentAnswer; delete current.answerBeforeChange; delete current.unsentBeforeChange;
      current.versionToken = randomUUID(); this.write(current);
      return this.metadata(current);
    })();
  }
}

function answersOf({ unsentAnswer, unsentBeforeChange, answerBeforeChange }: StoredInvitation): Pick<LinkedInvitation, 'unsentAnswer' | 'unsentBeforeChange' | 'answerBeforeChange'> {
  return { ...(unsentAnswer ? { unsentAnswer } : {}), ...(unsentBeforeChange ? { unsentBeforeChange } : {}), ...(answerBeforeChange ? { answerBeforeChange } : {}) };
}
function qualifiedUid(value: Pick<StoredInvitation, 'accountId' | 'organizer' | 'uid'>): string { return `invitation-${createHash('sha256').update(`${value.accountId}\u0000${value.organizer}\u0000${value.uid}`).digest('hex')}@sarvinbox.local`; }
/** For one meeting of a series that came without it. Never the series' own: that one arrives later. */
function aloneUid(value: StoredInvitation, start: number): string { return qualifiedUid(value).replace('@', `-${start}@`); }
function revisionOf(row: OccurrenceRow): Revision { return { sequence: row.sequence, dtstampMs: row.dtstamp_ms }; }
function startOf(row: OccurrenceRow, series: LocalCalendarEvent): number { return row.original_date && series.allDay ? startOfLocalDate(row.original_date, series.timeZone) : row.original_start; }
function isMeetingOf(series: LocalCalendarEvent, start: number, budget?: LocalCalendarExpansionBudget): boolean { return meetingsAt(series, [start], budget).has(start); }
/** The changed meeting that was on the calendar for this row is not any more. */
function shownSingleGone(row: OccurrenceRow, events: Map<string, LocalCalendarEvent>): boolean { return row.moved !== null && row.superseded === HOLDS && !!row.event_id && !events.has(row.event_id); }
/** Neither the series nor a meeting kept apart from it is on the calendar at this start. */
function isOff(series: LocalCalendarEvent, start: number, singles: Map<number, LocalCalendarEvent>): boolean { return !!series.excludedStarts?.includes(start) && !singles.has(start); }
/** A change to a meeting this version of the series does not have, newer than it. */
function isWaiting(item: SettledRow): boolean { return item.row.moved !== null && item.row.user_deleted !== 1 && item.standing === HOLDS && !item.belongs; }
function tooManyChanges(): UserFacingError { return calendarRefusal('SERIES_CHANGE_UNSUPPORTED', 'This invitation has too many changed occurrences.'); }
/** Single meetings of a series that reached us without it: events of their own, by event id. */
function meetingsAlone(rows: OccurrenceRow[], events: Map<string, LocalCalendarEvent>): Map<string, LocalCalendarEvent> {
  return new Map(rows.flatMap(row => { const event = row.event_id ? events.get(row.event_id) : undefined; return event && !event.parentEventId ? [[event.id, event] as const] : []; }));
}
/** The same meetings at the same times, whatever was left out or changed. A whole day is a date: the zone it was read in says nothing. */
function sameTimes(a: LocalCalendarEvent, b: LocalCalendarEvent): boolean {
  const times = (event: LocalCalendarEvent) => scheduleIdentity({ ...event, excludedStarts: [], ...(event.allDay ? { timeZone: '' } : {}) });
  return times(a) === times(b);
}
/** What an earlier version of the series tells about since when it has had its present times (`series`), and which changes it replaced. */
function learnFromOlder(current: StoredInvitation, older: ParsedIncomingCalendarInvitation, series: LocalCalendarEvent): void {
  const since = current.timesSince ?? current.sequence;
  if (!sameTimes(older.event!, series)) {
    current.otherTimesAt = Math.max(older.sequence, current.otherTimesAt ?? 0);
    if (older.sequence >= since) current.timesSince = current.sequence;
  } else if (older.sequence < since && older.sequence > (current.otherTimesAt ?? -1)) current.timesSince = older.sequence;
  noteRestored(current, older.event, older, series);
  if (older.changes && (!current.listedAt || compare(older, current.listedAt) > 0)) current.listedAt = { sequence: older.sequence, dtstampMs: older.dtstampMs };
}
/** Remembers the dates this earlier version (`before`, sent at `at`) left out and `now` has again. */
function noteRestored(current: StoredInvitation, before: LocalCalendarEvent | undefined, at: Revision, now: LocalCalendarEvent): void {
  if (!before?.excludedStarts?.length) return;
  const leftOut = new Set(now.excludedStarts);
  const restored = new Map(Object.entries(current.restored ?? {}));
  for (const start of before.excludedStarts) {
    const known = restored.get(String(start));
    if (!leftOut.has(start) && (!known || compare(at, known) > 0)) restored.set(String(start), { sequence: at.sequence, dtstampMs: at.dtstampMs });
  }
  // As many as may differ in one series; a list that long is no organizer's doing.
  if (restored.size) current.restored = Object.fromEntries([...restored].slice(-MAX_CHANGED_MEETINGS));
}
/**
 * The emails of all invitations, the organizer's latest word on each event
 * last. An email about one meeting never stands for the series beside one about
 * the series. For mail read before revisions were kept with it only the order
 * it was read in is known: it gives way to an email of the present version.
 */
function inOrderOfRevision(rows: EmailRow[], values: Map<string, StoredInvitation | undefined>): Array<{ row: EmailRow; value: StoredInvitation }> {
  return rows.flatMap(row => {
    const value = values.get(row.id);
    if (!value) return [];
    const revision = { sequence: row.sequence ?? 0, dtstampMs: row.dtstamp_ms ?? 0 };
    const latest = row.change_sequence === null ? value : { sequence: row.change_sequence, dtstampMs: row.change_dtstamp_ms! };
    return [{ row, value, revision, own: row.original_start === null || row.event_id ? 1 : 0, rank: row.sequence === null ? 1 : compare(revision, latest) >= 0 ? 2 : 0 }];
  }).sort((a, b) => a.own - b.own || a.rank - b.rank || compare(a.revision, b.revision) || a.row.position - b.row.position);
}
/** The meetings of a series kept apart from it, by the start they had in it. */
function singlesOf(series: LocalCalendarEvent, events: Map<string, LocalCalendarEvent>): Map<number, LocalCalendarEvent> { return new Map([...events.values()].filter(event => event.parentEventId === series.id).map(event => [event.originalStartMs!, event])); }
/** A whole day belongs to the series' zone, whichever zone was on screen when the change was read. */
function inZoneOf(series: LocalCalendarEvent, moved: LocalCalendarEvent): LocalCalendarEvent { return series.allDay && moved.allDay ? { ...moved, timeZone: series.timeZone } : moved; }
function sameTimeInSeries(series: LocalCalendarEventInput, start: number, moved: LocalCalendarEvent): boolean { return moved.startMs === start && moved.allDay === series.allDay && moved.endMs - moved.startMs === series.endMs - series.startMs; }
/** One meeting as the organizer changed it, with the user's own answer, reminder, notes and "show as busy" for the series or, if they set it apart, for this meeting. */
function changedMeeting(current: StoredInvitation, start: number, moved: LocalCalendarEvent, series: LocalCalendarEventInput, own?: LocalCalendarEvent): LocalCalendarEventInput {
  const kept = personalFields(own ?? series);
  const answered = own?.status === 'confirmed' && own.startMs === moved.startMs && own.endMs === moved.endMs;
  // They accepted the old time, not this one.
  const state = participationState(current.response === 'accepted' && !answered && !sameTimeInSeries(series, start, moved) ? 'needs-action' : current.response);
  return { ...moved, calendarId: series.calendarId, ...kept, ...state, busy: state.busy && (own?.status === 'cancelled' ? series.busy : kept.busy) };
}
function scheduleIdentity(event: LocalCalendarEvent): string { return JSON.stringify({ ...(event.allDay ? { startDate: event.startDate, endDate: event.endDate } : { startMs: event.startMs, endMs: event.endMs }), allDay: event.allDay, recurrence: event.recurrence, ...(event.recurrence ? { timeZone: event.timeZone } : {}), excludedStarts: event.excludedStarts ?? [] }); }
function participationState(response: LocalCalendarInvitationParticipation): Pick<LocalCalendarEvent, 'status' | 'busy'> { return { status: response === 'declined' ? 'cancelled' : response === 'accepted' ? 'confirmed' : 'tentative', busy: response !== 'declined' }; }
function calendarsContain(calendar: LocalCalendarService, id: string | undefined): string | undefined { return id && calendar.getCalendars().some(value => value.id === id) ? id : undefined; }
let singleton: LocalCalendarInvitationService | undefined;
export function getLocalCalendarInvitationService(): LocalCalendarInvitationService { return singleton ??= new LocalCalendarInvitationService(); }
