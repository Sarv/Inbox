/** The fixed code app.log gets for an invitation that was not read (live note 12). */
import { describe, expect, it } from 'vitest';

import { CalendarInvitationValidationError, parseIncomingCalendarInvitation } from '../../../../electron/services/local-calendar-invitation-parser';
import { calendarRefusalCode } from '../../../../electron/services/local-calendar-refusals';
import { googleInvitation, invitationIcs } from '../../../helpers/invitation-ics';

const refusal = (ics: string, fromAddress = 'organizer@example.com') => {
  try { parseIncomingCalendarInvitation({ ics, fromAddress, accountEmail: 'me@example.com', calendarId: 'c', timeZone: 'UTC', now: Date.parse('2026-01-05T08:00Z') }); }
  catch (error) { expect(error).toBeInstanceOf(CalendarInvitationValidationError); return (error as CalendarInvitationValidationError).code; }
  return 'read';
};

describe('why an invitation was not read', () => {
  // Breaks: every refusal looks the same in the log, so nobody sees which kind of invitation is missing.
  it.each([
    ['read', invitationIcs()],
    ['NOT_ICALENDAR', 'nothing'],
    ['TOO_LARGE', 'x'.repeat(256 * 1024 + 1)],
    ['METHOD_UNSUPPORTED', invitationIcs({ method: 'REPLY' })],
    ['ENTRY_UNSUPPORTED', invitationIcs().replace('END:VCALENDAR', 'BEGIN:VTODO\r\nUID:t\r\nEND:VTODO\r\nEND:VCALENDAR')],
    ['SEVERAL_MEETINGS', invitationIcs({}, [{ uid: 'another' }])],
    ['IDENTITY_INVALID', invitationIcs().replace('UID:meeting-uid\r\n', '')],
    ['PARTICIPANTS_INVALID', invitationIcs().replace('mailto:me@example.com', 'https://example.com/me')],
    ['ORGANIZER_NOT_SENDER', invitationIcs(), 'assistant@example.com'],
    ['ORGANIZER_DELEGATED', invitationIcs().replace('ORGANIZER;', 'ORGANIZER;SENT-BY="mailto:assistant@example.com";')],
    ['NOT_AN_ATTENDEE', invitationIcs({ attendee: 'team@example.com' })],
    ['REVISION_INVALID', invitationIcs({ stamp: '20270105T070000Z' })],
    ['REVISION_INVALID', invitationIcs({ sequence: -1 })],
    ['REVISION_INVALID', invitationIcs({ stamp: '20260105T070000' })],
    ['PARTICIPANTS_INVALID', invitationIcs({ extra: ['ATTENDEE:mailto:me@example.com'] })],
    ['IDENTITY_INVALID', invitationIcs({ extra: ['SEQUENCE:1'] })],
    ['IDENTITY_INVALID', invitationIcs({ uid: ' ' })],
    ['STATUS_UNSUPPORTED', invitationIcs({ extra: ['STATUS:CANCELLED'] })],
    ['TIME_INVALID', invitationIcs({ times: ['DTSTART:20260105T100000Z'] })],
    ...['DTSTART:20260105T100000Z|DTEND:20260105T110000Z|DURATION:PT1H', 'DTSTART:20260105T100000Z|DTEND;VALUE=DATE:20260106', 'DTSTART:20260105T100000Z|DURATION:-PT1H', 'DTSTART;VALUE=DATE:20260105|DURATION:PT1H']
      .map((times): [string, string] => ['TIME_INVALID', invitationIcs({ times: times.split('|') })]),
    ['TIME_FLOATING', invitationIcs({ times: ['DTSTART:20260105T100000', 'DTEND:20260105T110000'] })],
    ['TIME_ZONE_UNKNOWN', invitationIcs({ times: ['DTSTART;TZID=Moon/Base:20260105T100000', 'DTEND;TZID=Moon/Base:20260105T110000'] })],
    ['RULE_UNSUPPORTED', googleInvitation({ rule: 'FREQ=YEARLY' })],
    ['RULE_UNSUPPORTED', googleInvitation({ rule: 'FREQ=MONTHLY;BYDAY=1TU' })],
    ['RULE_UNSUPPORTED', googleInvitation({ rule: 'FREQ=WEEKLY;BYDAY=1TU' })],
    ['RULE_UNSUPPORTED', googleInvitation({ rule: 'FREQ=WEEKLY;BYDAY=WE' })],
    ['RULE_UNSUPPORTED', googleInvitation({ rule: 'FREQ=MONTHLY;BYMONTHDAY=20' })],
    ['RULE_END_INVALID', googleInvitation({ rule: 'FREQ=WEEKLY;BYDAY=TU;UNTIL=20260301' })],
    ['SERIES_CHANGE_UNSUPPORTED', invitationIcs({ extra: ['RECURRENCE-ID;RANGE=THISANDFUTURE:20260105T100000Z'] })],
    ['EVENT_INVALID', invitationIcs({ times: ['DTSTART:20260105T100000Z', 'DTEND:20260105T090000Z'] })],
  ])('is %s', (code, ics, from?: string) => { expect(refusal(ics, from)).toBe(code); });

  // Breaks: an error of the parser or the database, whose words quote the invitation, passes for one of ours.
  it('says no more than that for a failure that is not ours', () => {
    expect(calendarRefusalCode(Object.assign(new Error('SUMMARY:Sentinel'), { code: 'SUMMARY:Sentinel' }))).toBe('UNREADABLE');
  });
});
