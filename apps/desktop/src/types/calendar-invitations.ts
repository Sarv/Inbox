import type { LocalCalendarEvent, LocalCalendarRecurrence } from './local-calendar';

export type LocalCalendarInvitationResponse = 'accepted' | 'tentative' | 'declined';
export type LocalCalendarInvitationParticipation = 'needs-action' | LocalCalendarInvitationResponse;
/**
 * An answer the organizer has not received: waiting in the account's Outbox, or
 * given up on there. `unknown`: the Outbox could not be read, so it may still go out.
 */
export interface LocalCalendarUnsentResponse { response: LocalCalendarInvitationResponse; state: 'waiting' | 'failed' | 'unknown' }

/** Local invitation state. A response never implies delivery unless the send result says so. */
export interface LocalCalendarInvitation {
  id: string;
  accountId: string;
  accountEmail: string;
  uid: string;
  organizer: string;
  organizerName?: string;
  /** The event on the calendar. Absent for a meeting that was deleted there: its times are then the organizer's latest. */
  eventId?: string;
  calendarId?: string;
  title: string;
  startMs?: number;
  /** When the first meeting that is on the calendar starts, if the series' own first one was moved, cancelled or deleted. */
  firstShownMs?: number;
  endMs?: number;
  timeZone?: string;
  allDay?: boolean;
  recurrence: boolean;
  /** How the whole series repeats. Absent for an email about one meeting of it. */
  repeats?: LocalCalendarRecurrence;
  /** The answer the organizer was sent. One still in the Outbox is `unsentResponse`. */
  response: LocalCalendarInvitationParticipation;
  unsentResponse?: LocalCalendarUnsentResponse;
  /** What the user had answered before the organizer changed the time. Only until they answer again. */
  answerBeforeChange?: LocalCalendarInvitationResponse;
  cancelled: boolean;
  sequence: number;
  dtstampMs: number;
  /** Changes whenever the organizer update or local response changes. */
  versionToken: string;
  /** Present for an email about a single recurring occurrence: cancelled, or else moved or changed to the times given here. */
  occurrenceStartMs?: number;
}

export interface LocalCalendarInvitationEmailRequest { accountId: string; emailId: string }
export interface LocalCalendarInvitationResponseRequest extends LocalCalendarInvitationEmailRequest { response: LocalCalendarInvitationResponse }
export interface LocalCalendarInvitationResponseResult { invitation: LocalCalendarInvitation; delivery: 'sent' | 'queued' }
export interface LocalCalendarInvitationIngestInput extends LocalCalendarInvitationEmailRequest {
  accountEmail: string;
  fromAddress: string;
  ics: string;
  /** The organizer is a colleague or someone the user has written to: the meeting gets the default reminder at once. */
  organizerKnown?: boolean;
  /** An old email read again because the app learned to read it: it must not bring back a meeting the user deleted. */
  reread?: boolean;
}
export interface LocalCalendarInvitationIngestResult {
  status: 'added' | 'updated' | 'cancelled' | 'unchanged' | 'stale';
  invitation: LocalCalendarInvitation;
  event?: LocalCalendarEvent;
}

/** Main-process only: prepared on an explicit RSVP click, then handed to the outbox. */
export interface LocalCalendarPreparedInvitationResponse {
  invitation: LocalCalendarInvitation;
  invitationId: string;
  accountId: string;
  accountEmail: string;
  organizer: string;
  subject: string;
  replyIcs: string;
  response: LocalCalendarInvitationResponse;
  versionToken: string;
}
