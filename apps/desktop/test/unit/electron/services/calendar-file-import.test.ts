import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../../electron/services/core-db', () => ({ getCoreDb: () => { throw new Error('Not needed here.'); } }));

import { prepareCalendarFileImport } from '../../../../electron/services/calendar-file-import';
import { MAX_EXTERNAL_ICS_BYTES } from '../../../../electron/services/external-open-service';
import { readCalendarFile } from '../../../../electron/services/local-calendar-ics';
import { MAX_CALENDAR_FILE_BYTES } from '../../../../src/utils/local-calendar';

const file = (method: string) => ['BEGIN:VCALENDAR', 'VERSION:2.0', `METHOD:${method}`, 'BEGIN:VEVENT', 'UID:meeting', 'DTSTART:20261021T100000Z', 'DTEND:20261021T110000Z', 'ATTENDEE:mailto:person@example.com', 'ORGANIZER:mailto:host@example.com', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT5M', 'DESCRIPTION:Reminder', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');

describe('explicit calendar-file imports', () => {
  it('imports a meeting request as a passive local copy with no RSVP or remote alarm', () => {
    const result = prepareCalendarFileImport(file('REQUEST'));
    expect(result).toContain('METHOD:PUBLISH'); expect(result).toContain('UID:meeting'); expect(result).toContain('DTSTART:20261021T100000Z');
    expect(result).not.toMatch(/ATTENDEE|ORGANIZER|VALARM/);
  });
  it.each(['CANCEL', 'REPLY'])('does not let a %s file change a scheduled meeting', method => {
    expect(() => prepareCalendarFileImport(file(method))).toThrow('original email account');
  });
  it('preserves ordinary published calendars', () => {
    expect(prepareCalendarFileImport(file('PUBLISH'))).toContain('METHOD:PUBLISH');
  });
  // Changed deliberately (audit calendar-5): the limit here was 256 KB, while the file had been accepted up to 1 MB.
  // Breaks: a file is taken when it is opened and refused when it is imported.
  it('takes every file that could be opened', () => {
    expect(MAX_CALENDAR_FILE_BYTES).toBe(MAX_EXTERNAL_ICS_BYTES);
    const large = file('PUBLISH').replace('UID:meeting', `UID:meeting\r\nDESCRIPTION:${'x'.repeat(900 * 1024)}`);
    expect(prepareCalendarFileImport(large)).toContain('UID:meeting');
  });
  it.each([null, 'not a calendar', `${file('PUBLISH')}${'x'.repeat(MAX_CALENDAR_FILE_BYTES)}`, file('ADD')])('rejects malformed or unsupported files', value => {
    expect(() => prepareCalendarFileImport(value)).toThrow();
  });
});

describe('a saved invitation with cancelled meetings in it', () => {
  const event = (uid: string, ...extra: string[]) => ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${uid}`, ...extra, 'END:VEVENT'];
  const at = (day: string, hour = '10') => [`DTSTART;TZID=Europe/Berlin:202601${day}T${hour}0000`, `DTEND;TZID=Europe/Berlin:202601${day}T${hour}3000`];
  const request = (...events: string[][]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', ...events.flat(), 'END:VCALENDAR'].join('\r\n');
  const weekly = event('Weekly', ...at('06'), 'RRULE:FREQ=WEEKLY;COUNT=4');
  const off = (uid: string, ...which: string[]) => event(uid, ...at('13'), ...which, 'STATUS:CANCELLED');
  const load = (text: string) => readCalendarFile(prepareCalendarFileImport(text), 'c', Date.parse('2026-01-05T08:00Z'));
  const reason = 'This meeting was cancelled.';

  // Breaks: one cancelled meeting in a file stops all the others from being imported.
  it('imports the others and names the cancelled one', () => {
    const { series, skipped } = load(request(event('Review', ...at('07')), off('Planning'), event('Lunch', ...at('08'))));
    expect(series.map(item => item.event.title)).toEqual(['Review', 'Lunch']);
    expect(skipped).toEqual([{ title: 'Planning', date: '2026-01-13', reason }]);
  });
  // Breaks: the date the organizer called off is imported as a meeting that takes place.
  it.each([
    ['a time in the series\' zone', weekly, 'RECURRENCE-ID;TZID=Europe/Berlin:20260113T100000'],
    ['a whole day', event('Weekly', 'DTSTART;VALUE=DATE:20260106', 'DTEND;VALUE=DATE:20260107', 'RRULE:FREQ=WEEKLY;COUNT=4'), 'RECURRENCE-ID;VALUE=DATE:20260113'],
  ])('leaves a cancelled meeting out of its series (%s)', (_name, series, which) => {
    const read = load(request(series, off('Weekly', which), [...event('Weekly', ...at('20', '15')).slice(0, -1), which.replace('20260113', '20260120'), 'END:VEVENT']));
    if (which.includes('DATE:')) expect(read.series[0]!.event.excludedStarts).toEqual([Date.parse('2026-01-13T00:00Z'), Date.parse('2026-01-20T00:00Z')]);
    else expect(read.series[0]!.event.excludedStarts).toEqual([Date.parse('2026-01-13T09:00Z'), Date.parse('2026-01-20T09:00Z')]);
    expect(read.series[0]!.exceptions).toHaveLength(1);
    expect(read.skipped).toEqual([{ title: 'Weekly', date: '2026-01-13', reason }]);
  });
  it('leaves a series cancelled whole out with all its meetings, named once', () => {
    const { series, skipped } = load(request([...weekly.slice(0, -1), 'STATUS:CANCELLED', 'END:VEVENT'], event('Weekly', ...at('14'), 'RECURRENCE-ID;TZID=Europe/Berlin:20260113T100000'), event('Review', ...at('07'))));
    expect(series.map(item => item.event.title)).toEqual(['Review']);
    expect(skipped).toEqual([{ title: 'Weekly', date: '2026-01-06', reason }]);
  });
  // Breaks: "this and all later meetings" called off is imported as one date less.
  it('does not import a series cancelled from one date on as if it went on', () => {
    const { series, skipped } = load(request(weekly, off('Weekly', 'RECURRENCE-ID;RANGE=THISANDFUTURE;TZID=Europe/Berlin:20260113T100000'), event('Review', ...at('07'))));
    expect(series.map(item => item.event.title)).toEqual(['Review']);
    expect(skipped).toEqual([{ title: 'Weekly', date: '2026-01-06', reason: 'Unsupported recurrence exception.' }]);
  });
  it('still refuses a file with nothing but cancelled meetings', () => {
    expect(() => prepareCalendarFileImport(request(off('Planning'), off('Weekly', 'RECURRENCE-ID;TZID=Europe/Berlin:20260113T100000')))).toThrow('cannot be imported as a new appointment');
  });
});
