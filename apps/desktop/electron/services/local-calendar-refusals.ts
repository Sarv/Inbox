import { isUserFacingError, UserFacingError } from '@sarvinbox/core';

/**
 * Why an event or an invitation was not read. The sentence is for the user; the
 * code is for app.log, where a sentence says nothing about which rule it was
 * and the invitation's own words must never appear.
 */
export type CalendarRefusalCode =
  /** The email is not an invitation we may use: where it lies, who it is from, what it carries. */
  | 'NOT_READY' | 'FOLDER_NOT_READ' | 'AUTH_RECORD_UNREADABLE' | 'AUTHENTICATION_FAILED' | 'NO_INVITATION' | 'TOO_LARGE'
  | 'NOT_ICALENDAR' | 'METHOD_UNSUPPORTED' | 'ENTRY_UNSUPPORTED' | 'SEVERAL_MEETINGS' | 'EVENT_COUNT'
  /** Who and what it is about. */
  | 'IDENTITY_INVALID' | 'IDENTITY_CHANGED' | 'PARTICIPANTS_INVALID' | 'ORGANIZER_NOT_SENDER' | 'ORGANIZER_DELEGATED' | 'NOT_AN_ATTENDEE' | 'REVISION_INVALID'
  /** The meeting itself. */
  | 'STATUS_UNSUPPORTED' | 'TIME_ZONE_UNKNOWN' | 'TIME_INVALID' | 'TIME_FLOATING' | 'RULE_UNSUPPORTED' | 'RULE_END_INVALID' | 'SERIES_CHANGE_UNSUPPORTED' | 'NOT_IN_SERIES'
  /** Reading it would take the app too long: a series too long, or too many changes to one. It stays that way. */
  | 'SERIES_TOO_LONG' | 'SERIES_TOO_MANY_CHANGES'
  /** Anything the event's own checks refuse without a code. */
  | 'EVENT_INVALID'
  /** Not iCalendar the reader could finish with: its own error, whose words quote the invitation. */
  | 'UNREADABLE';

/** The code of a failure met while an invitation was read, whoever threw it. */
export function calendarRefusalCode(error: unknown): CalendarRefusalCode { return isUserFacingError(error) ? error.code as CalendarRefusalCode | undefined ?? 'EVENT_INVALID' : 'UNREADABLE'; }

export function calendarRefusal(code: CalendarRefusalCode, message: string): UserFacingError { return new UserFacingError(message, { code }); }
