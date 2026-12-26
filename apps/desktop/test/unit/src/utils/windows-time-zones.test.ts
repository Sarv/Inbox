import { describe, expect, it } from 'vitest';

import { wallClockToInstant } from '../../../../src/utils/local-calendar';
import { calendarTimeZone, knownCalendarTimeZone } from '../../../../src/utils/windows-time-zones';

// Outlook and Teams name time zones the Windows way. A regression here means
// their invitations never reach the calendar, or arrive at the wrong hour.
describe('calendarTimeZone', () => {
  it('reads Windows names as their IANA zone', () => {
    const at = (tzid: string, wall: string) => new Date(wallClockToInstant(wall, calendarTimeZone(tzid))).toISOString();
    expect(at('India Standard Time', '2026-12-18T15:30')).toBe('2026-12-18T10:00:00.000Z');
    // "Standard Time" is only a name: the zone still has summer time.
    expect(at('Romance Standard Time', '2026-10-19T09:30')).toBe('2026-10-19T07:30:00.000Z');
    expect(at('Pacific Standard Time', '2026-12-21T02:00')).toBe('2026-12-21T10:00:00.000Z');
  });

  it('keeps an IANA zone and UTC as they are', () => {
    expect(calendarTimeZone('Asia/Kolkata')).toBe('Asia/Kolkata');
    expect(calendarTimeZone('UTC')).toBe('UTC');
  });

  // Breaks: an invitation that names its zone as Outlook's list shows it is not added.
  it.each([
    ['(UTC+05:30) Chennai, Kolkata, Mumbai, New Delhi', '2026-07-01T10:00', '2026-07-01T04:30'],
    ['(UTC+01:00) Amsterdam, Berlin, Bern, Rome, Stockholm, Vienna', '2026-07-01T10:00', '2026-07-01T08:00'],
    ['(UTC+01:00) Amsterdam, Berlin, Bern, Rom, Stockholm, Wien', '2026-01-01T10:00', '2026-01-01T09:00'],
    ['(UTC-05:00) Eastern Time (US & Canada)', '2026-07-01T10:00', '2026-07-01T14:00'],
    ['(GMT-08:00) Pacific Time (US & Canada); Tijuana', '2026-01-01T10:00', '2026-01-01T18:00'],
    ['(UTC+06:30) Yangon (Rangoon)', '2026-01-01T10:00', '2026-01-01T03:30'],
    ['(UTC-03:00) City of Buenos Aires', '2026-01-01T10:00', '2026-01-01T13:00'],
    ['(UTC+08:00) Beijing, Chongqing, Hong Kong, Urumqi', '2026-01-01T10:00', '2026-01-01T02:00'],
    ['(UTC+10:00) Canberra, Melbourne, Sydney', '2026-01-01T10:00', '2025-12-31T23:00'],
    ['(UTC) Dublin, Edinburgh, Lisbon, London', '2026-07-01T10:00', '2026-07-01T09:00'],
    ['(UTC) Coordinated Universal Time', '2026-07-01T10:00', '2026-07-01T10:00'],
  ])('reads Outlook\'s own name %s', (tzid, wall, instant) => {
    expect(new Date(wallClockToInstant(wall, calendarTimeZone(tzid))).toISOString().slice(0, 16)).toBe(instant);
  });

  // Breaks: a place whose clock does not agree with the offset beside it gives a wrong time.
  it.each(['(UTC+05:00) Kolkata', '(UTC+02:00) Coordinated Universal Time', '(UTC+11:00) Solomon Is., New Caledonia', '(UTC+05:30)', `(UTC+05:30) ${'x, '.repeat(80)}Kolkata`])(
    'does not guess from %s', tzid => {
      expect(knownCalendarTimeZone(tzid)).toBeNull();
      expect(() => calendarTimeZone(tzid)).toThrow();
    });

  // A guessed zone would put the meeting at the wrong time without a word.
  it.each(['Customized Time Zone', '', 'constructor'])('refuses %j instead of guessing', tzid => {
    expect(() => calendarTimeZone(tzid)).toThrow('This time zone is not known.');
  });
});
