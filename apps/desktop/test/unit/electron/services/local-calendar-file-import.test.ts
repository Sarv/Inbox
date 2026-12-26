/** Importing a calendar file: the good events come in, the others are named with a reason (audit calendar-5). */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../electron/services/core-db', () => ({ getCoreDb: () => { throw new Error('Use an isolated calendar database.'); } }));

import { parseLocalCalendarIcs } from '../../../../electron/services/local-calendar-ics';
import { LocalCalendarService } from '../../../../electron/services/local-calendar-service';
import { MAX_CALENDAR_FILE_BYTES } from '../../../../src/utils/local-calendar';

const NOW = Date.parse('2026-01-05T08:00Z');
const range = { startMs: Date.parse('2026-01-05T00:00Z'), endMs: Date.parse('2026-02-05T00:00Z') };
let db: Database.Database;
let service: LocalCalendarService;
let calendarId: string;
beforeEach(() => { db = new Database(':memory:'); service = new LocalCalendarService(db, () => NOW); calendarId = service.getCalendars()[0]!.id; service.savePreferences({ ...service.getPreferences(), timeZone: 'UTC' }); });
afterEach(() => db.close());

const file = (parts: string[][], header: string[] = []) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Fixture//EN', ...header, ...parts.flat(), 'END:VCALENDAR'].join('\r\n');
const event = (uid: string, extra: string[] = [], times = ['DTSTART:20260106T100000Z', 'DTEND:20260106T110000Z']) => ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${uid}`, ...times, ...extra, 'END:VEVENT'];
const alarm = (...lines: string[]) => ['BEGIN:VALARM', ...lines, 'END:VALARM'];
const load = (text: string) => service.importIcs({ calendarId, text });
const titles = () => service.snapshot(range).occurrences.map(item => item.event.title);

describe('importing what can be imported', () => {
  // Breaks: one birthday that repeats yearly stops a whole calendar from coming in, and nothing says which event it was.
  it('imports 20 good events and names the one it cannot show', () => {
    const good = Array.from({ length: 20 }, (_, index) => event(`Good ${index + 1}`));
    const result = load(file([...good.slice(0, 10), event('Birthday', ['RRULE:FREQ=YEARLY'], ['DTSTART;VALUE=DATE:20260312', 'DTEND;VALUE=DATE:20260313']), ...good.slice(10)]));
    expect(result).toEqual({ imported: 20, skipped: [{ title: 'Birthday', date: '2026-03-12', reason: 'Only daily, weekly and monthly recurrence can be imported.' }] });
    expect(new Set(titles()).size).toBe(20);
  });

  // Breaks: importing the file again doubles every event, or drops the ones that came in the first time.
  it('changes nothing when the same file is imported again', () => {
    const text = file([event('One'), event('Bad', ['RRULE:FREQ=YEARLY']), event('Two')]);
    expect(load(text)).toEqual(load(text));
    expect(titles().sort()).toEqual(['One', 'Two']);
  });

  // Breaks: a series comes in with one meeting at the wrong time, because its change could not be read.
  it('leaves a series out whole when one of its meetings cannot be read', () => {
    const series = event('Weekly', ['RRULE:FREQ=WEEKLY;COUNT=3']);
    const changed = event('Weekly', ['RECURRENCE-ID:20260113T100000Z'], ['DTSTART:20260113T150000', 'DTEND:20260113T160000']);
    const result = load(file([series, changed, event('Other')]));
    expect(result).toMatchObject({ imported: 1, skipped: [{ title: 'Weekly', date: '2026-01-06' }] });
    expect(titles()).toEqual(['Other']);
    // The same with a change that can be read.
    expect(load(file([series, event('Weekly', ['RECURRENCE-ID:20260113T100000Z'], ['DTSTART:20260113T150000Z', 'DTEND:20260113T160000Z'])]))).toEqual({ imported: 2 });
    expect(service.snapshot(range).occurrences.filter(item => item.event.title === 'Weekly').map(item => new Date(item.startMs).toISOString().slice(5, 16))).toEqual(['01-06T10:00', '01-13T15:00', '01-20T10:00']);
  });

  it.each([
    ['an excluded date it does not have', [event('Weekly', ['RRULE:FREQ=WEEKLY', 'EXDATE:20260107T100000Z'])]],
    ['two changes to the same meeting', [event('Weekly', ['RRULE:FREQ=WEEKLY']), event('Weekly', ['RECURRENCE-ID:20260113T100000Z']), event('Weekly', ['RECURRENCE-ID:20260113T100000Z'])]],
    ['a change to a meeting it does not have', [event('Weekly', ['RRULE:FREQ=WEEKLY']), event('Weekly', ['RECURRENCE-ID:20260114T100000Z'])]],
    ['a change to all following meetings', [event('Weekly', ['RRULE:FREQ=WEEKLY']), event('Weekly', ['RECURRENCE-ID;RANGE=THISANDFUTURE:20260113T100000Z'])]],
    ['the same event twice', [event('Weekly'), event('Weekly')]],
  ])('leaves out a series with %s', (_name, parts) => {
    expect(load(file([...parts, event('Other')]))).toMatchObject({ imported: 1, skipped: [{ title: 'Weekly' }] });
  });

  // Breaks: a calendar exported by a phone or by Google comes in without any event, only because of its alarms.
  it.each([
    ['a notice and an email', [...alarm('ACTION:EMAIL', 'TRIGGER:-PT30M'), ...alarm('ACTION:DISPLAY', 'TRIGGER:-PT15M')], 15],
    ['a sound', alarm('ACTION:AUDIO', 'TRIGGER:-PT1H'), 60],
    ['the start itself', alarm('ACTION:DISPLAY', 'TRIGGER:PT0S'), 0],
    ['the day before', alarm('ACTION:DISPLAY', 'TRIGGER:-P1D'), 1440],
    ['a fixed time', alarm('ACTION:NONE', 'TRIGGER;VALUE=DATE-TIME:19760401T005545Z'), null],
    ['after the start', alarm('ACTION:DISPLAY', 'TRIGGER:PT5M'), null],
    ['before the end', alarm('ACTION:DISPLAY', 'TRIGGER;RELATED=END:-PT5M'), null],
    ['half a minute', alarm('ACTION:DISPLAY', 'TRIGGER:-PT90S'), null],
    ['a month before', alarm('ACTION:DISPLAY', 'TRIGGER:-P30D'), null],
    ['no time at all', alarm('ACTION:DISPLAY'), null],
  ])('keeps the first alarm it can give: %s', (_name, lines, minutes) => {
    expect(load(file([event('Alarm', lines)]))).toEqual({ imported: 1 });
    expect(service.snapshot(range).occurrences[0]!.event.reminderMinutes).toBe(minutes);
  });

  // Breaks: a task or note in the file refuses it, or disappears without a word.
  it('names tasks, notes and entries without an identifier, and ignores the rest', () => {
    const result = load(file([
      ['BEGIN:VTIMEZONE', 'TZID:Nowhere/Known', 'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+0000', 'TZOFFSETTO:+0000', 'END:STANDARD', 'END:VTIMEZONE'],
      ['BEGIN:VTODO', 'UID:t', 'SUMMARY:Pay rent', 'DUE;VALUE=DATE:20260201', 'END:VTODO'], ['BEGIN:VJOURNAL', 'UID:j', 'END:VJOURNAL'],
      ['BEGIN:VEVENT', 'SUMMARY:No identifier', 'DTSTART:20260106T100000Z', 'DTEND:20260106T110000Z', 'END:VEVENT'],
      event('Good'), ['BEGIN:VEVENT', 'UID:untitled', 'SUMMARY:', 'DTSTART:20260107T100000Z', 'DTEND:20260107T110000Z', 'END:VEVENT'],
    ], ['X-WR-TIMEZONE:Nowhere/Known']));
    expect(result).toEqual({ imported: 2, skipped: [
      { title: 'No identifier', date: '2026-01-06', reason: 'Each event needs a valid unique UID.' },
      { title: 'Pay rent', date: '2026-02-01', reason: 'Tasks cannot be imported, only events.' },
      { title: 'Untitled event', reason: 'Notes cannot be imported, only events.' }] });
    expect(titles()).toEqual(['Good', 'Untitled event']);
  });

  it('reads whole days in the calendar\'s own zone, and names a long title in short', () => {
    const result = load(file([event('Day off', [], ['DTSTART;VALUE=DATE:20260107', 'DTEND;VALUE=DATE:20260108']), ['BEGIN:VEVENT', 'UID:long', `SUMMARY:${'Long '.repeat(80)}`, 'DTSTART:20260106T100000Z', 'DTEND:20260106T110000Z', 'RRULE:FREQ=YEARLY', 'END:VEVENT']], ['X-WR-TIMEZONE:Asia/Tokyo']));
    expect(service.snapshot(range).occurrences[0]!.event).toMatchObject({ timeZone: 'Asia/Tokyo', startDate: '2026-01-07' });
    expect(result.skipped![0]!.title).toHaveLength(120);
  });
});

describe('cancelled events in a file', () => {
  const cancelled = { reason: 'This meeting was cancelled.' };

  // Breaks: a meeting that does not take place comes in, counted as imported and named nowhere (audit CAL-D19).
  it.each([['no method', []], ['a published calendar', ['METHOD:PUBLISH']]])('are left out and named, with %s', (_name, header) => {
    expect(load(file([event('One'), event('Off', ['STATUS:CANCELLED']), event('Odd zone', ['STATUS:cancelled'], ['DTSTART;TZID=Moon/Base:20260107T100000', 'DTEND;TZID=Moon/Base:20260107T110000'])], header)))
      .toEqual({ imported: 1, skipped: [{ title: 'Off', date: '2026-01-06', ...cancelled }, { title: 'Odd zone', date: '2026-01-07', ...cancelled }] });
    expect(titles()).toEqual(['One']);
    // Nothing else in it: said so, and nothing is refused as "no calendar".
    expect(load(file([event('Off', ['STATUS:CANCELLED'])], header))).toMatchObject({ imported: 0, skipped: [{ title: 'Off' }] });
  });

  // Breaks: one date called off comes in as a meeting that takes place, or takes its whole series with it.
  it('are taken off the series they belong to', () => {
    expect(load(file([event('Weekly', ['RRULE:FREQ=WEEKLY;COUNT=3']), event('Weekly', ['RECURRENCE-ID:20260113T100000Z', 'STATUS:CANCELLED'], ['DTSTART:20260113T100000Z', 'DTEND:20260113T110000Z'])])))
      .toEqual({ imported: 1, skipped: [{ title: 'Weekly', date: '2026-01-13', ...cancelled }] });
    expect(service.snapshot(range).occurrences.map(item => new Date(item.startMs).toISOString().slice(5, 10))).toEqual(['01-06', '01-20']);
  });

  // Breaks: a file read again says that a match is off, and the calendar goes on showing it as taking place.
  it('cross out what the calendar has already', () => {
    const series = event('Weekly', ['RRULE:FREQ=WEEKLY;COUNT=3']);
    load(file([event('Match'), series]));
    expect(load(file([event('Match', ['STATUS:CANCELLED']), series, event('Weekly', ['RECURRENCE-ID:20260113T100000Z', 'STATUS:CANCELLED'], ['DTSTART:20260113T100000Z', 'DTEND:20260113T110000Z']), event('New', ['STATUS:CANCELLED'])])))
      .toMatchObject({ imported: 3, skipped: [{ title: 'New', ...cancelled }] });
    const shown = service.snapshot(range).occurrences.map(item => `${item.event.title} ${new Date(item.startMs).toISOString().slice(5, 10)} ${item.event.status}`).sort();
    expect(shown).toEqual(['Match 01-06 cancelled', 'Weekly 01-06 confirmed', 'Weekly 01-13 cancelled', 'Weekly 01-20 confirmed']);
    // In another calendar it is new, and stays out.
    const other = service.saveCalendar({ name: 'Other', color: '#336699', visible: true, blocksAvailability: true, isDefault: false }).id;
    expect(service.importIcs({ calendarId: other, text: file([event('Match', ['STATUS:CANCELLED'])]) })).toMatchObject({ imported: 0 });
  });
});

// Changed deliberately (CAL-D20): an event with a title over 300 characters used to be left out.
// Breaks: a meeting is missing because somebody wrote a long title, or its title reads backwards.
describe('texts somebody else wrote', () => {
  it('cuts what is too long, and takes out the signs that turn a title around', () => {
    const emoji = `${'x'.repeat(298)}\u{1F600}y`;
    const result = load(file([
      event('One', [`DESCRIPTION:${'d'.repeat(40_000)}`, `LOCATION:${'l'.repeat(3000)}`]),
      ['BEGIN:VEVENT', 'UID:turned', 'SUMMARY:Pay \u202Egnp.exe\u202C', 'LOCATION:\u2066Room\u2069 4', 'DTSTART:20260107T100000Z', 'DTEND:20260107T110000Z', 'END:VEVENT'],
      ['BEGIN:VEVENT', 'UID:long', `SUMMARY:${emoji}`, 'DTSTART:20260108T100000Z', 'DTEND:20260108T110000Z', 'END:VEVENT'],
      ['BEGIN:VEVENT', 'UID:only', 'SUMMARY:\u202E', 'DTSTART:20260109T100000Z', 'DTEND:20260109T110000Z', 'END:VEVENT'],
      ['BEGIN:VEVENT', 'SUMMARY:No \u202Eidentifier', 'DTSTART:20260106T100000Z', 'DTEND:20260106T110000Z', 'END:VEVENT'],
    ]));
    expect(result).toMatchObject({ imported: 4, skipped: [{ title: 'No identifier' }] });
    const [one, turned, long, only] = service.snapshot(range).occurrences.map(item => item.event);
    expect(one!.description).toHaveLength(30_000); expect(one!.description.endsWith('d…')).toBe(true);
    expect(one!.location).toHaveLength(2000);
    expect([turned!.title, turned!.location]).toEqual(['Pay gnp.exe', 'Room 4']);
    // Never half a character at the end.
    expect(long!.title).toBe(`${'x'.repeat(298)}…`);
    expect(only!.title).toBe('Untitled event');
  });
});

describe('a file that is no calendar', () => {
  // Breaks: an unreadable file answers "0 events imported", as if it had been an empty calendar.
  it.each([
    ['no calendar', 'hello', 'not a valid iCalendar file'],
    ['another document', 'BEGIN:VCARD\r\nEND:VCARD', 'Import a VCALENDAR file.'],
    ['an empty calendar', file([]), 'There are no events'],
    ['a meeting request', file([event('One')], ['METHOD:REQUEST']), 'Meeting requests and cancellations'],
    ['a zero byte', `${file([event('One')])}\u0000`, 'smaller than 1 MB'],
    ['more than 1 MB', file([event('One', [`DESCRIPTION:${'x'.repeat(MAX_CALENDAR_FILE_BYTES)}`])]), 'smaller than 1 MB'],
    ['too many events', file(Array.from({ length: 2001 }, (_, index) => event(String(index)))), 'between 1 and 2000'],
  ])('is refused: %s', (_name, text, message) => {
    expect(() => load(text)).toThrow(message);
    expect(titles()).toEqual([]);
  });
  // Breaks: a failed write leaves half of the file in the calendar.
  it('imports nothing when saving fails', () => {
    db.exec("CREATE TRIGGER refuse BEFORE INSERT ON local_calendar_events WHEN NEW.uid = 'Two' BEGIN SELECT RAISE(ABORT, 'disk'); END;");
    expect(() => load(file([event('One'), event('Two')]))).toThrow('disk');
    expect(titles()).toEqual([]);
  });
});

// Breaks: an invitation is applied without the part of it that could not be read.
it('still reads an invitation whole or not at all', () => {
  const read = (parts: string[][]) => () => parseLocalCalendarIcs(file(parts), calendarId, NOW);
  expect(read([event('One')])()).toHaveLength(1);
  expect(read([event('One'), event('Bad', ['RRULE:FREQ=YEARLY'])])).toThrow('Only daily');
  expect(read([['BEGIN:VTODO', 'UID:t', 'END:VTODO'], event('One')])).toThrow('unsupported calendar entries');
  expect(read([])).toThrow('between 1 and 2000');
});

describe('importing a calendar again', () => {
  const weekly = ['RRULE:FREQ=WEEKLY;COUNT=4'];
  const SECOND = Date.parse('2026-01-13T10:00Z');
  const saved = (title: string) => [...service.getEvents().values()].find(item => item.title === title && !item.parentEventId)!;
  const note = (id: string, privateNotes: string | undefined, startMs?: number) => {
    const event = service.getEvent(id)!;
    return startMs === undefined ? service.saveEvent({ ...event, privateNotes }) : service.saveEvent({ ...service.occurrenceOf(event, startMs)!, id, scope: 'occurrence', occurrenceStartMs: startMs, privateNotes });
  };
  const notes = () => Object.fromEntries(service.snapshot(range).occurrences.map(item => [`${item.event.title} ${new Date(item.startMs).toISOString().slice(8, 10)}`, item.event.privateNotes]));

  // Breaks: exporting a calendar and importing it again, or importing a newer file, wipes the notes typed on its events.
  it('keeps the private notes, which no exported file contains', () => {
    load(file([event('Review'), event('Weekly', weekly)]));
    note(saved('Review').id, 'Ask about the budget'); note(saved('Weekly').id, 'Room 4'); note(saved('Weekly').id, 'Bring the plan', SECOND);
    const before = notes();
    expect(before).toEqual({ 'Review 06': 'Ask about the budget', 'Weekly 06': 'Room 4', 'Weekly 13': 'Bring the plan', 'Weekly 20': 'Room 4', 'Weekly 27': 'Room 4' });
    const { text } = service.exportIcs({ calendarId });
    expect(text).not.toMatch(/budget|Room 4|Bring the plan/);
    load(text);
    expect(notes()).toEqual(before);
    // A newer file, from somewhere else, changes what it says and nothing more. The one meeting with its own note keeps it.
    load(file([event('Weekly', weekly, ['DTSTART:20260106T100000Z', 'DTEND:20260106T113000Z'])]));
    expect(notes()).toEqual(before);
    expect(service.snapshot(range).occurrences.filter(item => item.event.title === 'Weekly').map(item => item.endMs - item.startMs)).toEqual(Array(4).fill(90 * 60_000));
  });
  it('gives a meeting the file changed the notes of its series, unless the user had cleared them there', () => {
    load(file([event('Weekly', weekly)]));
    const { id } = saved('Weekly'); note(id, 'Room 4'); note(id, undefined, SECOND);
    const changed = (day: string) => ['BEGIN:VEVENT', 'UID:Weekly', 'SUMMARY:Weekly', `RECURRENCE-ID:202601${day}T100000Z`, `DTSTART:202601${day}T150000Z`, `DTEND:202601${day}T160000Z`, 'END:VEVENT'];
    load(file([event('Weekly', weekly), changed('13'), changed('20')]));
    expect(notes()).toEqual({ 'Weekly 06': 'Room 4', 'Weekly 13': undefined, 'Weekly 20': 'Room 4', 'Weekly 27': 'Room 4' });
  });
  it('lets a note go with a meeting that the file does not have any more, and keeps it in its own calendar', () => {
    load(file([event('Weekly', weekly)]));
    const { id } = saved('Weekly'); note(id, 'Mine', SECOND);
    const other = service.saveCalendar({ name: 'Other', color: '#16a34a', visible: true, blocksAvailability: true, isDefault: false });
    service.importIcs({ calendarId: other.id, text: file([event('Weekly', weekly)]) });
    expect(service.snapshot(range).occurrences.filter(item => item.event.calendarId === other.id).map(item => item.event.privateNotes)).toEqual(Array(4).fill(undefined));
    load(file([event('Weekly', [...weekly, 'EXDATE:20260113T100000Z'])]));
    expect(service.snapshot(range).occurrences.filter(item => item.event.calendarId === calendarId).map(item => [item.startMs === SECOND, item.event.privateNotes])).toEqual(Array(3).fill([false, undefined]));
  });
  // Breaks: a saved event that cannot be read right now is overwritten, and its notes with it.
  it('replaces nothing while the saved events cannot be read', () => {
    load(file([event('Review')])); const { id } = saved('Review'); note(id, 'Mine');
    const row = () => (db.prepare('SELECT data FROM local_calendar_events WHERE id=?').get(id) as { data: string }).data;
    db.prepare("UPDATE local_calendar_events SET data=json_set(data,'$.endMs','x') WHERE id=?").run(id);
    const before = row();
    expect(() => load(file([event('Review')]))).toThrow();
    expect(row()).toBe(before);
  });
});
