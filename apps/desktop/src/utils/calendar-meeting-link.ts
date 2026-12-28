/**
 * Where a calendar entry carries its online meeting besides the place and the
 * notes: URL (RFC 5545), CONFERENCE (RFC 7986), and Google's and Microsoft's
 * own properties. For main (events saved from mail and files) and the
 * renderer (the invitation card), so both find the same link.
 */
import type ICAL from 'ical.js';

const PROPERTIES = ['url', 'conference', 'x-google-conference', 'x-microsoft-skypeteamsmeetingurl'];

/** The texts a meeting link may be in, in the order `findMeetingLink` should read them. */
export function conferenceTexts(component: ICAL.Component): string[] {
  return PROPERTIES.flatMap(name => component.getAllProperties(name)).map(property => String(property.getFirstValue() ?? ''));
}
