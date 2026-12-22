import { describe, expect, it } from 'vitest';

import { wallClockToInstant } from '../../../../src/utils/local-calendar';
import { calendarTimeZone } from '../../../../src/utils/windows-time-zones';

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

  // A guessed zone would put the meeting at the wrong time without a word.
  it.each(['Customized Time Zone', '', 'constructor'])('refuses %j instead of guessing', tzid => {
    expect(() => calendarTimeZone(tzid)).toThrow('Unsupported timezone');
  });
});
