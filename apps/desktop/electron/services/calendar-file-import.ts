import { UserFacingError } from '@sarvinbox/core';
import ICAL from 'ical.js';

import { CALENDAR_FILE_TOO_LARGE, MAX_CALENDAR_FILE_BYTES } from '../../src/utils/local-calendar';

import { isCancelledEntry } from './local-calendar-ics';

/**
 * A user-imported file may make a local copy, but cannot act as an organizer.
 * Answers the text to import; `readCalendarFile` leaves the cancelled meetings
 * out of it, as out of every other file.
 */
export function prepareCalendarFileImport(text: unknown): string {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_CALENDAR_FILE_BYTES || text.includes('\0')) throw new UserFacingError(CALENDAR_FILE_TOO_LARGE);
  let calendar: ICAL.Component;
  try { calendar = new ICAL.Component(ICAL.parse(text)); } catch { throw new UserFacingError('This calendar file could not be read.'); }
  if (calendar.name !== 'vcalendar' || calendar.getAllProperties('method').length > 1) throw new UserFacingError('Choose a valid iCalendar document.');
  const method = String(calendar.getFirstPropertyValue('method') ?? 'PUBLISH').toUpperCase();
  if (method === 'CANCEL' || method === 'REPLY') throw new UserFacingError('Meeting responses and cancellations must arrive through the original email account to update a meeting.');
  if (method !== 'PUBLISH' && method !== 'REQUEST') throw new UserFacingError('This calendar file uses an unsupported scheduling method.');
  if (method === 'REQUEST') {
    calendar.updatePropertyWithValue('method', 'PUBLISH');
    const events = calendar.getAllSubcomponents('vevent');
    if (events.length && events.every(isCancelledEntry)) throw new UserFacingError('A cancelled invitation cannot be imported as a new appointment.');
    for (const event of events) {
      event.removeAllProperties('attendee');
      event.removeAllProperties('organizer');
      event.removeAllSubcomponents('valarm');
    }
  }
  return calendar.toString();
}
