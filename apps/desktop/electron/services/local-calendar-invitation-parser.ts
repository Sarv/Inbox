import { createHash } from 'node:crypto';

import { isUserFacingError, UserFacingError } from '@sarvinbox/core';
import emailAddresses from 'email-addresses';
import ICAL from 'ical.js';

import type { LocalCalendarEvent } from '../../src/types/local-calendar';
import { resolveCalendarZones } from '../../src/utils/calendar-file-zones';
import { validateTimeZone } from '../../src/utils/local-calendar';

import { parseLocalCalendarIcs, receivedName, readLocalCalendarIcsTime } from './local-calendar-ics';
import { MAX_CHANGED_MEETINGS } from './local-calendar-model';
import type { LocalCalendarExpansionBudget } from './local-calendar-recurrence';
import { calendarRefusal, calendarRefusalCode, type CalendarRefusalCode } from './local-calendar-refusals';

/**
 * An invitation this app will not use, said in a sentence our code wrote for
 * the user (a `UserFacingError`, shown as it is, CASA 6.2.1). Never built from
 * a parser's message, which quotes the invitation's text.
 */
export class CalendarInvitationValidationError extends UserFacingError {
  /** The saved meeting now says that it may be out of date. */
  marked = false;
  /** `change`: what the refused email was about, when it is known to come from the organizer. */
  constructor(message: string, readonly change?: RefusedInvitationChange, code?: CalendarRefusalCode) { super(message, { code }); this.name = 'CalendarInvitationValidationError'; }
}

/** An organizer's message this app will not use, told apart well enough to say that the saved meeting may be out of date. */
export interface RefusedInvitationChange {
  uid: string;
  organizer: string;
  sequence: number;
  dtstampMs: number;
  /** About one meeting of a series, not the whole of it. */
  single: boolean;
  /** Which one, when that could be read. */
  startMs?: number;
}

/** The organizer's word on one meeting of a series: how it is now, or, without an event, that it was cancelled. */
export interface IncomingOccurrenceChange {
  startMs: number;
  /** All-day series: the local date the meeting had. */
  date?: string;
  sequence: number;
  dtstampMs: number;
  event?: LocalCalendarEvent;
}

export interface ParsedIncomingCalendarInvitation {
  method: 'REQUEST' | 'CANCEL';
  uid: string;
  organizer: string;
  organizerName?: string;
  accountEmail: string;
  addressed: boolean;
  sequence: number;
  dtstampMs: number;
  recurrenceStartMs?: number;
  recurrenceDate?: string;
  /** The meeting or series; with `recurrenceStartMs`, that one meeting as it is now. */
  event?: LocalCalendarEvent;
  /** A series sent together with the meetings of it that differ. */
  changes?: IncomingOccurrenceChange[];
  /** Canonical inert event, retained only for a later explicit RSVP. */
  replyTemplate: string;
  fingerprint: string;
}

export function invitationEmailAddress(value: string, label = 'email address'): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 1000 || /[\r\n]/.test(value) || value.includes('\u0000')) throw calendarRefusal('PARTICIPANTS_INVALID', `Invalid invitation ${label}.`);
  const parsed = emailAddresses.parseOneAddress({ input: value.trim(), partial: false, strict: true });
  if (!parsed || parsed.type !== 'mailbox' || !parsed.address || parsed.address.length > 320 || !parsed.address.includes('@')) throw calendarRefusal('PARTICIPANTS_INVALID', `Invalid invitation ${label}.`);
  return parsed.address.toLowerCase();
}

function calendarAddress(value: unknown): string {
  if (typeof value !== 'string' || !/^mailto:/i.test(value) || /[?%]/.test(value)) throw calendarRefusal('PARTICIPANTS_INVALID', 'Only direct email invitation participants are supported.');
  return invitationEmailAddress(value.slice(7), 'participant');
}

type Component = InstanceType<typeof ICAL.Component>;
type ParseInput = { ics: string; fromAddress: string; accountEmail: string; calendarId: string; timeZone: string; now: number;
  /** How much looking for meetings in a series this email may still cost. */
  budget?: LocalCalendarExpansionBudget };
const newer = (a: { sequence: number; dtstampMs: number }, b: { sequence: number; dtstampMs: number }) => a.sequence - b.sequence || a.dtstampMs - b.dtstampMs;

/** Who and what one VEVENT of an invitation is about. `found` is filled as far as it can be read. */
function readIdentity(component: Component, method: string, from: string, accountEmail: string, input: ParseInput, found: Partial<RefusedInvitationChange>) {
  for (const name of ['uid', 'organizer', 'dtstamp']) if (component.getAllProperties(name).length !== 1) throw calendarRefusal('IDENTITY_INVALID', `The invitation requires exactly one ${name.toUpperCase()}.`);
  for (const name of ['sequence', 'recurrence-id', 'status', 'summary']) if (component.getAllProperties(name).length > 1) throw calendarRefusal('IDENTITY_INVALID', `The invitation contains multiple ${name.toUpperCase()} fields.`);
  const uid = component.getFirstPropertyValue('uid');
  if (typeof uid !== 'string' || !uid.trim() || uid.length > 500 || /[\r\n]/.test(uid) || uid.includes('\u0000')) throw calendarRefusal('IDENTITY_INVALID', 'The invitation needs a valid UID.');
  const organizerProperty = component.getFirstProperty('organizer')!;
  const organizer = calendarAddress(organizerProperty.getFirstValue());
  if (organizer !== from) throw calendarRefusal('ORGANIZER_NOT_SENDER', 'The invitation organizer does not match the email sender. Forwarded or delegated invitations need manual review.');
  const sentBy = organizerProperty.getParameter('sent-by');
  if (sentBy !== undefined && calendarAddress(sentBy) !== organizer) throw calendarRefusal('ORGANIZER_DELEGATED', 'Delegated meeting organizers are not supported automatically.');
  const cn = organizerProperty.getParameter('cn');
  const organizerName = typeof cn === 'string' ? receivedName(cn, 200) || undefined : undefined;
  const attendees = component.getAllProperties('attendee');
  if (attendees.length > 2000) throw calendarRefusal('PARTICIPANTS_INVALID', 'This invitation contains too many participants.');
  const matches = attendees.filter(property => calendarAddress(property.getFirstValue()) === accountEmail);
  if (matches.length > 1) throw calendarRefusal('PARTICIPANTS_INVALID', 'The invitation repeats the recipient identity.');
  const addressed = matches.length === 1;
  if (!addressed && (method === 'REQUEST' || attendees.length > 0)) throw calendarRefusal('NOT_AN_ATTENDEE', 'This account is not an attendee of the invitation.');
  const sequence = component.hasProperty('sequence') ? component.getFirstPropertyValue('sequence') : 0;
  if (!Number.isSafeInteger(sequence) || (sequence as number) < 0 || (sequence as number) > 2_147_483_647) throw calendarRefusal('REVISION_INVALID', 'Invalid invitation sequence.');
  const stampProperty = component.getFirstProperty('dtstamp')!;
  const stamp = stampProperty.getFirstValue();
  if (!(stamp instanceof ICAL.Time) || stamp.isDate || stamp.zone?.tzid !== 'UTC') throw calendarRefusal('REVISION_INVALID', 'Invitation DTSTAMP must be a UTC timestamp.');
  const dtstampMs = readLocalCalendarIcsTime(stampProperty, stamp, 'UTC').ms;
  if (dtstampMs < 0 || dtstampMs > input.now + 86_400_000) throw calendarRefusal('REVISION_INVALID', 'The invitation timestamp is invalid or too far in the future.');
  Object.assign(found, { uid, organizer, sequence, dtstampMs, single: false });
  return { uid, organizer, organizerName, addressed, sequence: sequence as number, dtstampMs };
}

/** Which meeting of its series a VEVENT with a RECURRENCE-ID is about. */
function readRecurrenceId(component: Component, timeZone: string, found: Partial<RefusedInvitationChange>): { startMs: number; date?: string } {
  const property = component.getFirstProperty('recurrence-id')!;
  if (property.getParameter('range') || component.hasProperty('rrule')) throw calendarRefusal('SERIES_CHANGE_UNSUPPORTED', 'Recurrence range changes are not supported automatically.');
  found.single = true;
  const value = property.getFirstValue();
  if (!(value instanceof ICAL.Time)) throw calendarRefusal('SERIES_CHANGE_UNSUPPORTED', 'Invalid recurring occurrence identifier.');
  const recurrence = readLocalCalendarIcsTime(property, value, timeZone);
  found.startMs = recurrence.ms;
  return { startMs: recurrence.ms, ...(recurrence.allDay ? { date: recurrence.date } : {}) };
}

const leftOutDates = (component: Component): number => component.getAllProperties('exdate').reduce((total, property) => total + property.getValues().length, 0);

/** One VEVENT read strictly on its own: exactly one event, nothing left out silently. */
function readSingleEvent(root: Component, component: Component, input: ParseInput, timeZone: string): LocalCalendarEvent {
  const status = String(component.getFirstPropertyValue('status') ?? 'CONFIRMED').toUpperCase();
  if (!['CONFIRMED', 'TENTATIVE'].includes(status)) throw calendarRefusal('STATUS_UNSUPPORTED', 'A meeting request cannot cancel an event; use an organizer cancellation.');
  const event = new ICAL.Component(structuredClone(component.toJSON()));
  // Alarm preferences and app-owned timezone metadata are never accepted from
  // a remote invitation. DTSTART/DTEND retain their standards-based timezone.
  event.removeAllSubcomponents('valarm');
  event.removeAllProperties('x-sarv-timezone');
  // The meeting as it is now stands on its own; which one it was is read separately.
  event.removeAllProperties('recurrence-id');
  const calendar = new ICAL.Component(['vcalendar', [], []]);
  calendar.updatePropertyWithValue('version', '2.0');
  const calendarZone = root.getFirstPropertyValue('x-wr-timezone');
  if (typeof calendarZone === 'string') calendar.updatePropertyWithValue('x-wr-timezone', calendarZone);
  calendar.addSubcomponent(event);
  const parsed = parseLocalCalendarIcs(calendar.toString(), input.calendarId, input.now, timeZone, input.budget);
  if (parsed.length !== 1 || parsed[0]!.exceptions.length) throw calendarRefusal('SERIES_CHANGE_UNSUPPORTED', 'Unsupported recurring invitation changes.');
  return parsed[0]!.event;
}

/** Strict main-process iTIP gate. This parses no attachments and performs no network I/O. */
function parseInvitation(input: ParseInput, found: Partial<RefusedInvitationChange>): ParsedIncomingCalendarInvitation {
  if (typeof input.ics !== 'string' || Buffer.byteLength(input.ics, 'utf8') > 256 * 1024 || input.ics.includes('\u0000')) throw calendarRefusal('TOO_LARGE', 'Meeting invitations must be smaller than 256 KB.');
  const accountEmail = invitationEmailAddress(input.accountEmail, 'recipient');
  const from = invitationEmailAddress(input.fromAddress, 'sender');
  validateTimeZone(input.timeZone);
  let root: Component;
  try { root = new ICAL.Component(ICAL.parse(input.ics)); } catch { throw calendarRefusal('NOT_ICALENDAR', 'This is not a valid meeting invitation.'); }
  if (root.name !== 'vcalendar' || root.getFirstPropertyValue('version') !== '2.0' || root.getAllProperties('method').length !== 1) throw calendarRefusal('METHOD_UNSUPPORTED', 'Meeting invitations require a version 2.0 calendar and one scheduling method.');
  const method = String(root.getFirstPropertyValue('method')).toUpperCase();
  if (method !== 'REQUEST' && method !== 'CANCEL') throw calendarRefusal('METHOD_UNSUPPORTED', 'Only meeting requests and organizer cancellations can update the local calendar.');
  if (root.getAllSubcomponents().some(component => !['vevent', 'vtimezone'].includes(component.name))) throw calendarRefusal('ENTRY_UNSUPPORTED', 'This invitation contains unsupported calendar entries.');
  const events = root.getAllSubcomponents('vevent');
  if (!events.length || events.length > 200) throw calendarRefusal('SEVERAL_MEETINGS', 'Only one meeting or series per invitation is supported.');
  const masters = events.filter(component => !component.hasProperty('recurrence-id'));
  const component = masters[0] ?? events[0]!;
  const identity = readIdentity(component, method, from, accountEmail, input, found);
  // One series, alone or together with those of its meetings that differ.
  const others = events.filter(value => value !== component);
  if (others.length && (method !== 'REQUEST' || masters.length !== 1)) throw calendarRefusal('SEVERAL_MEETINGS', 'Only one meeting or series per invitation is supported.');
  // Before anything is looked up, in the zones or in the series: more than this can never be saved, however often it is read.
  if (method === 'REQUEST' && events.some(value => leftOutDates(value) > MAX_CHANGED_MEETINGS)) throw calendarRefusal('SERIES_TOO_MANY_CHANGES', 'This invitation has too many changed occurrences.');
  // Everything below, and the reply built much later, works without the zone rules in this message.
  resolveCalendarZones(root, input.timeZone);
  const recurrence = component.hasProperty('recurrence-id') ? readRecurrenceId(component, input.timeZone, found) : undefined;
  const event = method === 'REQUEST' ? readSingleEvent(root, component, input, input.timeZone) : undefined;
  const changes = others.map((other): IncomingOccurrenceChange => {
    const own = readIdentity(other, method, from, accountEmail, input, {});
    if (own.uid !== identity.uid) throw calendarRefusal('SEVERAL_MEETINGS', 'Only one meeting or series per invitation is supported.');
    const { startMs, date } = readRecurrenceId(other, event!.timeZone, {});
    const cancelled = String(other.getFirstPropertyValue('status') ?? '').toUpperCase() === 'CANCELLED';
    // Sent in one message, so it is at least as new as the series beside it.
    const { sequence, dtstampMs } = newer(own, identity) >= 0 ? own : identity;
    return { startMs, ...(date ? { date } : {}), sequence, dtstampMs, ...(cancelled ? {} : { event: readSingleEvent(root, other, input, event!.timeZone) }) };
  });
  if (new Set(changes.map(change => change.startMs)).size !== changes.length) throw calendarRefusal('SERIES_CHANGE_UNSUPPORTED', 'The invitation changes the same meeting twice.');
  // A reply is reconstructed from an allowlist; no inbound alarms, URLs or
  // delegated attendees can become executable reply instructions.
  component.removeAllSubcomponents('valarm');
  component.removeAllProperties('x-sarv-timezone');
  return { method, uid: identity.uid, organizer: identity.organizer, ...(identity.organizerName ? { organizerName: identity.organizerName } : {}), accountEmail, addressed: identity.addressed, sequence: identity.sequence, dtstampMs: identity.dtstampMs,
    ...(recurrence ? { recurrenceStartMs: recurrence.startMs, ...(recurrence.date ? { recurrenceDate: recurrence.date } : {}) } : {}), ...(event ? { event } : {}), ...(changes.length ? { changes } : {}),
    replyTemplate: component.toString(), fingerprint: createHash('sha256').update(input.ics).digest('hex') };
}

export function parseIncomingCalendarInvitation(input: Parameters<typeof parseInvitation>[0]): ParsedIncomingCalendarInvitation {
  const found: Partial<RefusedInvitationChange> = {};
  try { return parseInvitation(input, found); }
  // Our own sentences keep their words; ical.js's, which quote the invitation, do not.
  catch (cause) { throw new CalendarInvitationValidationError(isUserFacingError(cause) ? cause.message : 'This meeting invitation is invalid.', found.uid === undefined ? undefined : found as RefusedInvitationChange, calendarRefusalCode(cause)); }
}
