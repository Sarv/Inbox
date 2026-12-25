/** A mail invitation's calendar part, as a test needs it. Example addresses only. */
export interface InvitationIcsOptions {
  method?: string;
  sequence?: number;
  stamp?: string;
  uid?: string;
  organizer?: string;
  attendee?: string | null;
  summary?: string;
  times?: string[];
  extra?: string[];
}

export function invitationEvent(options: InvitationIcsOptions = {}): string[] {
  return ['BEGIN:VEVENT', `UID:${options.uid ?? 'meeting-uid'}`, `DTSTAMP:${options.stamp ?? '20260105T070000Z'}`, `SEQUENCE:${options.sequence ?? 0}`,
    `ORGANIZER;CN=Organizer:mailto:${options.organizer ?? 'organizer@example.com'}`,
    ...(options.attendee === null ? [] : [`ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${options.attendee ?? 'me@example.com'}`]),
    `SUMMARY:${options.summary ?? 'Team planning'}`, ...(options.times ?? ['DTSTART:20260105T100000Z', 'DTEND:20260105T110000Z']), ...(options.extra ?? []), 'END:VEVENT'];
}

/** One calendar part holding the given events (one by default). */
export function invitationIcs(options: InvitationIcsOptions = {}, more: InvitationIcsOptions[] = [], header: string[] = []): string {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Fixture//EN', `METHOD:${options.method ?? 'REQUEST'}`, ...header,
    ...invitationEvent(options), ...more.flatMap(invitationEvent), 'END:VCALENDAR'].join('\r\n');
}

/**
 * A weekly invitation as Google Calendar writes one for a user whose week
 * starts on Sunday. Written by hand after the published format, not captured:
 * no real person, meeting or id is in it.
 */
export function googleInvitation(options: { rule?: string; sequence?: number; stamp?: string; start?: string; end?: string; extra?: string[]; more?: string[] } = {}): string {
  return ['BEGIN:VCALENDAR', 'PRODID:-//Google Inc//Google Calendar 70.9054//EN', 'VERSION:2.0', 'CALSCALE:GREGORIAN', 'METHOD:REQUEST',
    'BEGIN:VTIMEZONE', 'TZID:Asia/Kolkata', 'X-LIC-LOCATION:Asia/Kolkata', 'BEGIN:STANDARD', 'TZOFFSETFROM:+0530', 'TZOFFSETTO:+0530', 'TZNAME:GMT+5:30', 'DTSTART:19700101T000000', 'END:STANDARD', 'END:VTIMEZONE',
    'BEGIN:VEVENT', `DTSTART;TZID=Asia/Kolkata:${options.start ?? '20260106T110000'}`, `DTEND;TZID=Asia/Kolkata:${options.end ?? '20260106T113000'}`,
    ...(options.rule === '' ? [] : [`RRULE:${options.rule ?? 'FREQ=WEEKLY;WKST=SU;BYDAY=TU'}`]), `DTSTAMP:${options.stamp ?? '20260105T070000Z'}`, 'ORGANIZER;CN=Organizer:mailto:organizer@example.com', 'UID:7kukuqrfedlm2f9t0q3p5v6r1c@google.com',
    'ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=TRUE;CN=Organizer;X-NUM-GUESTS=0:mailto:organizer@example.com',
    'ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=me@example.com;X-NUM-GUESTS=0:mailto:me@example.com',
    'X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij', 'X-MICROSOFT-CDO-OWNERAPPTID:-1234567890', 'CREATED:20260105T065900Z',
    'DESCRIPTION:Weekly review\\n\\nJoin with Google Meet: https://meet.google.com/abc-defg-hij', 'LAST-MODIFIED:20260105T065900Z', 'LOCATION:', `SEQUENCE:${options.sequence ?? 0}`, 'STATUS:CONFIRMED', 'SUMMARY:Weekly review', 'TRANSP:OPAQUE', ...(options.extra ?? []), 'END:VEVENT',
    ...(options.more ?? []), 'END:VCALENDAR'].join('\r\n');
}

/** The same meeting as Outlook / Microsoft 365 writes it, with a Windows zone name. By hand as well. */
export function outlookInvitation(options: { rule?: string; sequence?: number; stamp?: string; start?: string; end?: string; extra?: string[] } = {}): string {
  return ['BEGIN:VCALENDAR', 'METHOD:REQUEST', 'PRODID:Microsoft Exchange Server 2010', 'VERSION:2.0',
    'BEGIN:VTIMEZONE', 'TZID:India Standard Time', 'BEGIN:STANDARD', 'DTSTART:16010101T000000', 'TZOFFSETFROM:+0530', 'TZOFFSETTO:+0530', 'END:STANDARD', 'BEGIN:DAYLIGHT', 'DTSTART:16010101T000000', 'TZOFFSETFROM:+0530', 'TZOFFSETTO:+0530', 'END:DAYLIGHT', 'END:VTIMEZONE',
    'BEGIN:VEVENT', 'ORGANIZER;CN=Organizer:mailto:organizer@example.com', 'ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=Me:mailto:me@example.com',
    'DESCRIPTION;LANGUAGE=en-US:Weekly review\\n', ...(options.rule === '' ? [] : [`RRULE:${options.rule ?? 'FREQ=WEEKLY;INTERVAL=1;BYDAY=TU;WKST=SU'}`]),
    'UID:040000008200E00074C5B7101A82E0080000000010C7A1F5D07CDC01000000000000000010000000AABBCCDDEEFF00112233445566778899', 'SUMMARY;LANGUAGE=en-US:Weekly review',
    `DTSTART;TZID=India Standard Time:${options.start ?? '20260106T110000'}`, `DTEND;TZID=India Standard Time:${options.end ?? '20260106T113000'}`, 'CLASS:PUBLIC', 'PRIORITY:5', `DTSTAMP:${options.stamp ?? '20260105T070000Z'}`, 'TRANSP:OPAQUE', 'STATUS:CONFIRMED', `SEQUENCE:${options.sequence ?? 0}`,
    'LOCATION;LANGUAGE=en-US:Microsoft Teams Meeting', 'X-MICROSOFT-CDO-APPT-SEQUENCE:0', 'X-MICROSOFT-CDO-BUSYSTATUS:TENTATIVE', 'X-MICROSOFT-CDO-INTENDEDSTATUS:BUSY', 'X-MICROSOFT-CDO-ALLDAYEVENT:FALSE', 'X-MICROSOFT-CDO-INSTTYPE:1',
    'X-MICROSOFT-SKYPETEAMSMEETINGURL:https://teams.microsoft.com/l/meetup-join/19%3ameeting_fixture%40thread.v2/0', ...(options.extra ?? []),
    'BEGIN:VALARM', 'DESCRIPTION:REMINDER', 'TRIGGER;RELATED=START:-PT15M', 'ACTION:DISPLAY', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
}

type Observance = { name?: 'STANDARD' | 'DAYLIGHT'; from: string; to: string; start?: string; rule?: string };
/** The rules Outlook and Exchange send with a zone they name themselves. */
export function zoneRules(tzid: string, observances: Observance[], extra: string[] = []): string[] {
  return ['BEGIN:VTIMEZONE', `TZID:${tzid}`, ...extra, ...observances.flatMap(({ name = 'STANDARD', from, to, start = '16010101T000000', rule }) => [
    `BEGIN:${name}`, `DTSTART:${start}`, `TZOFFSETFROM:${from}`, `TZOFFSETTO:${to}`, ...(rule ? [`RRULE:${rule}`] : []), `END:${name}`]), 'END:VTIMEZONE'];
}
/** The European Union's summer time, one hour ahead of UTC in winter, as Outlook writes it. */
export const EU_RULES: Observance[] = [
  { from: '+0200', to: '+0100', start: '16010101T030000', rule: 'FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=10' },
  { name: 'DAYLIGHT', from: '+0100', to: '+0200', start: '16010101T020000', rule: 'FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=3' },
];
