/** Zones only the calendar file explains: "Customized Time Zone" and its rules. */
import ICAL from 'ical.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { calendarFileWork, resolveCalendarZones, type ZoneWork } from '../../../../src/utils/calendar-file-zones';
import { wallClockToInstant } from '../../../../src/utils/local-calendar';
import { EU_RULES, invitationIcs, zoneRules } from '../../../helpers/invitation-ics';

const CUSTOM = 'Customized Time Zone';
const at = (tzid: string, ...walls: string[]) => walls.map((wall, index) => `${['DTSTART', 'DTEND'][index]};TZID=${tzid}:${wall}`);
/** The event's time lines after the file's own zones were read. */
const read = (ics: string, ownZone = 'Asia/Kolkata', work?: ZoneWork) => {
  const root = new ICAL.Component(ICAL.parse(ics));
  resolveCalendarZones(root, ownZone, work);
  // Written out and read again, as the parser and the saved reply do: without the rules.
  const event = new ICAL.Component(ICAL.parse(root.getFirstSubcomponent('vevent')!.toString()));
  return event.toString().split('\r\n').filter(line => /^(?:DTSTART|DTEND|EXDATE|RECURRENCE-ID|RDATE)/.test(line));
};
const instantOf = (line: string) => {
  const [, zone, wall] = /^[A-Z-]+(?:;TZID=([^:]+))?:(\d{8}T\d{4})/.exec(line)!;
  const text = `${wall!.slice(0, 4)}-${wall!.slice(4, 6)}-${wall!.slice(6, 8)}T${wall!.slice(9, 11)}:${wall!.slice(11, 13)}`;
  return new Date(zone ? wallClockToInstant(text, zone) : Date.parse(`${text}:00Z`)).toISOString().slice(0, 16);
};

describe('a zone with a name of its own', () => {
  // Breaks: a meeting from Outlook with a custom zone is not on the calendar, or at the wrong hour.
  it('takes the user\'s own zone when its clock is the same', () => {
    const ics = invitationIcs({ times: at(CUSTOM, '20260105T153000', '20260105T160000') }, [], zoneRules(CUSTOM, [{ from: '+0530', to: '+0530' }]));
    expect(read(ics)).toEqual(['DTSTART;TZID=Asia/Kolkata:20260105T153000', 'DTEND;TZID=Asia/Kolkata:20260105T160000']);
    // Another user: a zone with that clock, never their own.
    const lines = read(ics, 'Europe/Berlin');
    expect(lines.map(instantOf)).toEqual(['2026-01-05T10:00', '2026-01-05T10:30']);
    expect(lines[0]).toContain('TZID=Asia/');
  });

  // Breaks: a weekly meeting is an hour off after the clocks change.
  it('keeps summer time for a series', () => {
    const [start] = read(invitationIcs({ times: at(CUSTOM, '20260302T100000', '20260302T110000'), extra: ['RRULE:FREQ=WEEKLY'] }, [], zoneRules(CUSTOM, EU_RULES)), 'America/New_York');
    const zone = /TZID=([^:]+)/.exec(start!)![1]!;
    expect(new Date(wallClockToInstant('2026-03-23T10:00', zone)).toISOString()).toBe('2026-03-23T09:00:00.000Z');
    expect(new Date(wallClockToInstant('2026-03-30T10:00', zone)).toISOString()).toBe('2026-03-30T08:00:00.000Z');
  });

  // Breaks: "/mozilla.org/…/Europe/Berlin" shows the organizer's time in some other city.
  it('prefers the zone the file hints at', () => {
    const tzid = '/mozilla.org/20050126_1/Europe/Berlin';
    expect(read(invitationIcs({ times: at(tzid, '20260105T100000', '20260105T110000') }, [], zoneRules(tzid, EU_RULES)))[0]).toBe('DTSTART;TZID=Europe/Berlin:20260105T100000');
    expect(read(invitationIcs({ times: at('W', '20260105T100000', '20260105T110000') }, [], zoneRules('W', EU_RULES, ['X-LIC-LOCATION:Europe/Vienna'])))[0]).toBe('DTSTART;TZID=Europe/Vienna:20260105T100000');
    // A hint that does not keep the same time is not believed.
    expect(read(invitationIcs({ times: at('W', '20260105T100000', '20260105T110000') }, [], zoneRules('W', EU_RULES, ['X-LIC-LOCATION:Asia/Tokyo'])))[0]).not.toContain('Tokyo');
  });

  // Rules no named zone has: 20 minutes past the hour.
  const ODD = zoneRules(CUSTOM, [{ from: '+0420', to: '+0420' }]);
  // Breaks: a meeting with unusual rules is refused although its instant is known.
  it('puts a single event no zone fits at its instant on the user\'s clock', () => {
    const times = at(CUSTOM, '20260105T100030', '20260105T110000');
    expect(read(invitationIcs({ times }, [], ODD))).toEqual(['DTSTART;TZID=Asia/Kolkata:20260105T111030', 'DTEND;TZID=Asia/Kolkata:20260105T121000']);
    // The hour the user's clock shows twice cannot be written on it.
    const twice = at(CUSTOM, '20261025T044500', '20261025T054500');
    expect(read(invitationIcs({ times: twice }, [], ODD), 'Europe/Berlin').map(instantOf)).toEqual(['2026-10-25T00:25', '2026-10-25T01:25']);
    expect(read(invitationIcs({ times: twice }, [], ODD), 'Europe/Berlin')).toEqual(['DTSTART:20261025T002500Z', 'DTEND:20261025T012500Z']);
    // One changed meeting that arrives without its series.
    expect(read(invitationIcs({ times: at(CUSTOM, '20260105T100000', '20260105T110000'), extra: [`RECURRENCE-ID;TZID=${CUSTOM}:20260106T100000`] }, [], ODD)).map(instantOf))
      .toEqual(['2026-01-05T05:40', '2026-01-05T06:40', '2026-01-06T05:40']);
  });

  // Breaks: a series is put on the calendar with a clock that is not its own.
  it('leaves a series no zone fits as it is, to be refused', () => {
    const times = at(CUSTOM, '20260105T100000', '20260105T110000');
    for (const rule of ['FREQ=WEEKLY', 'FREQ=WEEKLY;COUNT=3', 'FREQ=DAILY;UNTIL=20260110T000000Z']) {
      expect(read(invitationIcs({ times, extra: [`RRULE:${rule}`] }, [], ODD))).toEqual(times);
    }
    // Clocks that change on a day no country has, in a series that goes over it.
    const odd = zoneRules(CUSTOM, [{ from: '+0200', to: '+0100', start: '16010115T030000', rule: 'FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=15' }, { name: 'DAYLIGHT', from: '+0100', to: '+0200', start: '16010601T020000', rule: 'FREQ=YEARLY;BYMONTH=6;BYMONTHDAY=1' }]);
    expect(read(invitationIcs({ times, extra: ['RRULE:FREQ=WEEKLY'] }, [], odd))).toEqual(times);
    // One that ends before that day has a clock we know.
    for (const rule of ['FREQ=DAILY;COUNT=5', 'FREQ=DAILY;UNTIL=20260110T000000Z', 'FREQ=WEEKLY;COUNT=1']) {
      expect(read(invitationIcs({ times, extra: [`RRULE:${rule}`] }, [], odd)).map(instantOf)).toEqual(['2026-01-05T08:00', '2026-01-05T09:00']);
    }
  });

  // Breaks: a skipped or changed meeting of the series is looked for at another time than the series has.
  it('reads the dates of the series and its exceptions with the same rules', () => {
    const lines = read(invitationIcs({ times: at(CUSTOM, '20260323T100000', '20260323T110000'), extra: ['RRULE:FREQ=WEEKLY', `EXDATE;TZID=${CUSTOM}:20260330T100000,20260406T100000`] }, [], zoneRules(CUSTOM, EU_RULES)), 'Europe/Paris');
    expect(lines).toEqual(['DTSTART;TZID=Europe/Paris:20260323T100000', 'DTEND;TZID=Europe/Paris:20260323T110000', 'EXDATE;TZID=Europe/Paris:20260330T100000,20260406T100000']);
  });

  // Breaks: a meeting in the night the clocks change is an hour off, because the zone found changes at another hour.
  it('checks the event\'s own hour, not only the days around it', () => {
    const late = zoneRules(CUSTOM, [EU_RULES[0]!, { ...EU_RULES[1]!, start: '16010101T050000' }]);
    expect(read(invitationIcs({ times: at(CUSTOM, '20260329T043000', '20260329T080000') }, [], late)).map(instantOf)).toEqual(['2026-03-29T03:30', '2026-03-29T06:00']);
  });

  // Breaks: a meeting before the first rule in the file is read as UTC.
  it('knows the time before the first change', () => {
    const rules = zoneRules(CUSTOM, [{ name: 'DAYLIGHT', from: '+0100', to: '+0200', start: '20260329T020000' }]);
    expect(read(invitationIcs({ times: at(CUSTOM, '20260105T100000', '20260105T110000') }, [], rules)).map(instantOf)).toEqual(['2026-01-05T09:00', '2026-01-05T10:00']);
  });
});

describe('what stays as it is', () => {
  const times = at(CUSTOM, '20260105T100000', '20260105T110000');
  it.each([
    // Breaks: a time is guessed for a zone nobody explained.
    ['a zone without rules', times, []],
    ['rules without an observance', times, zoneRules(CUSTOM, [])],
    ['rules of another zone', times, zoneRules('Other Zone', EU_RULES)],
    ['rules without an offset', times, ['BEGIN:VTIMEZONE', `TZID:${CUSTOM}`, 'BEGIN:STANDARD', 'DTSTART:16010101T000000', 'END:STANDARD', 'END:VTIMEZONE']],
    // Breaks: one hostile message keeps the app busy for minutes.
    ['clocks that change every second', times, zoneRules(CUSTOM, [{ from: '+0100', to: '+0200', rule: 'FREQ=SECONDLY' }])],
    ['a rule by the hour inside a yearly one', times, zoneRules(CUSTOM, [{ from: '+0100', to: '+0200', rule: 'FREQ=YEARLY;BYHOUR=1,2,3' }])],
    ['thousands of rules', times, zoneRules(CUSTOM, Array.from({ length: 101 }, () => EU_RULES[0]!))],
    ['a time in the year 9000', at(CUSTOM, '90000105T100000', '90000105T110000'), zoneRules(CUSTOM, EU_RULES)],
    ['a period', ['DTSTART:20260105T100000Z', `RDATE;TZID=${CUSTOM};VALUE=PERIOD:20260105T100000/PT1H`], zoneRules(CUSTOM, EU_RULES)],
    // Not ours to read: known by name, in UTC, or a whole day.
    ['a zone with a name we know', at('India Standard Time', '20260105T100000', '20260105T110000'), zoneRules('India Standard Time', EU_RULES)],
    ['UTC', ['DTSTART:20260105T100000Z', 'DTEND:20260105T110000Z'], zoneRules(CUSTOM, EU_RULES)],
    ['a whole day', ['DTSTART;VALUE=DATE:20260105', 'DTEND;VALUE=DATE:20260106'], zoneRules(CUSTOM, EU_RULES)],
  ])('%s', (_what, lines, header) => {
    expect(read(invitationIcs({ times: lines }, [], header))).toEqual(lines);
  });

  it('refuses a zone of the user nobody knows', () => {
    expect(() => read(invitationIcs(), 'Moon/Base')).toThrow('This time zone is not known.');
  });
});

/**
 * An invitation is read when it arrives, in the main process: what one costs is
 * the sender's choice. Counted, not timed: every time put on a zone's clock, and
 * every change of the clocks ical.js works out.
 */
describe('how much one file may cost', () => {
  afterEach(() => vi.restoreAllMocks());
  const count = () => {
    const clocks = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    const changes = vi.spyOn(ICAL.RecurIterator.prototype, 'next');
    return { clocks: () => clocks.mock.calls.length, changes: () => changes.mock.calls.length };
  };
  const times = at(CUSTOM, '20260105T100000', '20260105T110000');
  const zones = (total: number, rules: (index: number) => Parameters<typeof zoneRules>[1]) => Array.from({ length: total }, (_, index) => zoneRules(`Zone ${index}`, rules(index))).flat();
  const inEach = (total: number) => Array.from({ length: total }, (_, index) => `EXDATE;TZID=Zone ${index}:20260112T100000`);
  // Like every zone three hours ahead of UTC until late in the second year: each has to be compared to the end.
  const LATE = (index: number) => [{ from: '+0300', to: '+0310', start: `20271110T1000${String(index).padStart(2, '0')}` }];

  // Breaks: one invitation with many zones of its own holds up the whole app for minutes, with nothing clicked.
  it('stops comparing after a fixed number of times, however many zones a file describes', () => {
    const counted = count();
    const lines = read(invitationIcs({ extra: ['RRULE:FREQ=WEEKLY', ...inEach(20)] }, [], zones(20, LATE)));
    expect(lines.slice(2)).toEqual(inEach(20));
    expect(counted.clocks()).toBeGreaterThan(30_000);
    expect(counted.clocks()).toBeLessThan(41_000);
  }, heavyTestTimeout(500));

  // Breaks: rules that change the clocks every day, or in many zones at once, fill the memory until the app ends.
  it.each([
    ['a change every day', zoneRules(CUSTOM, [{ from: '+0530', to: '+0530', rule: 'FREQ=YEARLY;BYDAY=SU,MO,TU,WE,TH,FR,SA' }])],
    ['two changes every month', zoneRules(CUSTOM, [{ from: '+0530', to: '+0530', rule: 'FREQ=YEARLY;BYMONTHDAY=1,15' }])],
    ['a change every Sunday of a month, five times over', zoneRules(CUSTOM, Array.from({ length: 5 }, () => ({ from: '+0530', to: '+0530', rule: 'FREQ=YEARLY;BYDAY=SU;BYMONTH=3' })))],
    ['a hundred yearly changes', zoneRules(CUSTOM, Array.from({ length: 100 }, () => EU_RULES[0]!))],
    ['hundreds of dates', zoneRules(CUSTOM, [{ from: '+0530', to: '+0530' }]).flatMap(line => (line === 'END:STANDARD' ? [...Array.from({ length: 100 }, (_, index) => `RDATE:20260105T1000${String(index % 60).padStart(2, '0')}`), line] : [line]))],
    // ical.js reads the rules in any part of a zone, whatever it is called.
    ['a rule in a part with another name', [...zoneRules(CUSTOM, [{ from: '+0530', to: '+0530' }]).slice(0, -1), 'BEGIN:X-PART', 'DTSTART:19010101T000000', 'TZOFFSETFROM:+0530', 'TZOFFSETTO:+0530', 'RRULE:FREQ=DAILY', 'END:X-PART', 'END:VTIMEZONE']],
  ])('does not work out %s', (_what, header) => {
    const counted = count();
    expect(read(invitationIcs({ times }, [], header))).toEqual(times);
    expect(counted.changes()).toBe(0);
  });

  it('works out the changes of only so many zones', () => {
    const counted = count();
    read(invitationIcs({ extra: ['RRULE:FREQ=WEEKLY', ...inEach(60)] }, [], zones(60, () => EU_RULES)));
    expect(counted.changes()).toBeGreaterThan(5_000);
    expect(counted.changes()).toBeLessThan(11_000);
  }, heavyTestTimeout(500));

  // Breaks: a change on "the sixth Sunday" is searched for again with every time compared, for minutes.
  it('asks once for a change that never happens', () => {
    const counted = count();
    const never = zoneRules(CUSTOM, [{ from: '+0300', to: '+0310', rule: 'FREQ=YEARLY;BYDAY=6SU;BYMONTH=3' }]);
    expect(read(invitationIcs({ times }, [], never))).toEqual(times);
    expect(counted.changes()).toBe(1);
  });

  // Breaks: a real meeting beside an expensive zone is refused, or one in a zone read before is.
  it('still places single meetings, and zones it has found, when the comparisons are used up', () => {
    const ics = (extra: string[] = []) => invitationIcs({ times, extra }, [], zoneRules(CUSTOM, EU_RULES));
    const spent = { changes: 10_000, comparisons: 0 };
    // Not compared with any zone, so at its instant on the user's clock.
    expect(read(ics(), 'Asia/Kolkata', spent)).toEqual(['DTSTART;TZID=Asia/Kolkata:20260105T143000', 'DTEND;TZID=Asia/Kolkata:20260105T153000']);
    // A series needs a zone, and is refused rather than guessed.
    expect(read(ics(['RRULE:FREQ=WEEKLY']), 'Asia/Kolkata', { changes: 10_000, comparisons: 0 })).toEqual(times);
    expect(read(ics(['RRULE:FREQ=WEEKLY']), 'Asia/Kolkata', { changes: 0, comparisons: 40_000 })).toEqual(times);
    // More times than one meeting has: nothing is worked out for each of thousands.
    const many = Array.from({ length: 5 }, (_, day) => `EXDATE;TZID=${CUSTOM}:2026011${day}T100000`);
    expect(read(ics(many), 'Asia/Kolkata', { changes: 10_000, comparisons: 0 })).toEqual([...times, ...many]);
  });

  // Breaks: a calendar of many years exported from Outlook is imported only in part.
  it('is enough for a real calendar of thirty years in several zones, each named the same throughout', () => {
    const own = [EU_RULES, [{ from: '+0530', to: '+0530' }], [
      { from: '-0400', to: '-0500', start: '16010101T020000', rule: 'FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11' }, { name: 'DAYLIGHT' as const, from: '-0500', to: '-0400', start: '16010101T020000', rule: 'FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3' }]];
    const events = Array.from({ length: 90 }, (_, index) => ({ times: at(`Zone ${index % 3}`, `${2008 + Math.floor(index / 3)}0610T100000`, `${2008 + Math.floor(index / 3)}0610T110000`), extra: ['RRULE:FREQ=WEEKLY;COUNT=10'] }));
    const root = new ICAL.Component(ICAL.parse(invitationIcs(events[0], events.slice(1), zones(3, index => own[index]!))));
    const work = calendarFileWork();
    const counted = count();
    resolveCalendarZones(root, 'Asia/Tokyo', work);
    // Each zone's changes once, not again for every later year.
    expect(counted.changes()).toBeLessThan(3_000);
    const names = root.getAllSubcomponents('vevent').map(event => event.getFirstProperty('dtstart')!.getParameter('tzid') as string);
    expect(new Set(names).size).toBe(3);
    expect(names.some(name => name.startsWith('Zone'))).toBe(false);
    // Room to spare: half of what is allowed.
    expect(work.comparisons).toBeGreaterThan(100_000);
    expect(work.changes).toBeGreaterThan(20_000);
  }, heavyTestTimeout(500));
});
