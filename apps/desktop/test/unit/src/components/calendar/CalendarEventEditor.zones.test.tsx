// @vitest-environment happy-dom
/** The editor on the user's own clock, its default reminder, and what it allows on somebody else's meeting (audit calendar-1, calendar-6, calendar-9). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CalendarEventEditor } from '../../../../../src/components/calendar/CalendarEventEditor';
import { holdsUnsavedText } from '../../../../../src/hooks/useUnsavedText';
import type { LocalCalendar, LocalCalendarAPI, LocalCalendarEvent, LocalCalendarEventSource, LocalCalendarOccurrence, LocalCalendarPreferences } from '../../../../../src/types/local-calendar';
import { clock } from '../../../../helpers/clock';
import { act, cleanup, fire, render, settle, toggle, typeInto } from '../../../../helpers/render';

const calendar: LocalCalendar = { id: 'personal', name: 'Personal', color: '#2563eb', provider: 'local', visible: true, blocksAvailability: true, isDefault: true };
const preferences: LocalCalendarPreferences = { timeZone: 'Asia/Kolkata', workingDays: [1, 2, 3, 4, 5], workingStart: '09:00', workingEnd: '17:00', durationMinutes: 30, bufferBeforeMinutes: 0, bufferAfterMinutes: 0, minimumNoticeMinutes: 0, slotIntervalMinutes: 15 };
const saveEvent = vi.fn<LocalCalendarAPI['saveEvent']>();
const props = { calendars: [calendar], preferences, date: '2026-10-21', onSaved: vi.fn(), onClose: vi.fn() };
const at = (text: string) => Date.parse(`${text}Z`);
const vilnius: LocalCalendarEvent = { id: 'meeting', calendarId: calendar.id, title: 'Vilnius sync', description: 'Agenda', location: 'Room 4', startMs: at('2026-10-21T07:30'), endMs: at('2026-10-21T08:30'), timeZone: 'Europe/Vilnius', allDay: false, busy: true, status: 'confirmed', reminderMinutes: null, updatedAt: 0 };
const occurrence = (event: LocalCalendarEvent, startMs = event.startMs): LocalCalendarOccurrence => ({ eventId: event.id, occurrenceId: `${event.id}:${startMs}`, startMs, endMs: startMs + event.endMs - event.startMs, event });
const source: LocalCalendarEventSource = { accountId: 'a', emailId: 'm', organizer: 'organizer@example.com', response: 'accepted' };
type View = ReturnType<typeof render>;
const value = (view: View, label: string) => (view.byLabel(label) as HTMLInputElement).value;
const choose = (view: View, label: string, next: string) => { const field = view.byLabel(label) as HTMLSelectElement; act(() => { field.value = next; field.dispatchEvent(new Event('change', { bubbles: true })); }); };
const save = async (view: View) => { fire(view.all('button').find(item => item.textContent?.trim() === 'Save event') ?? null, 'click'); await settle(); return saveEvent.mock.calls.at(-1)?.[0]; };
const allDay = (view: View) => toggle(view.all('label').find(label => label.textContent?.trim() === 'All day')!.querySelector('input'));

beforeEach(() => {
  vi.clearAllMocks();
  saveEvent.mockImplementation(async input => ({ success: true, data: { ...input, id: 'saved', updatedAt: 0 } }));
  Object.assign(window, { electronAPI: { calendar: { saveEvent } } });
});
afterEach(cleanup);

// Breaks: the user opens a meeting that may have moved and is not told that its time is in doubt.
it('says when the organizer sent a change that could not be applied', () => {
  const view = render(<CalendarEventEditor {...props} occurrence={occurrence(vilnius)} source={{ ...source, unreadChange: { emailId: 'x', single: false } }} />);
  expect(view.find('[role="note"]')?.textContent).toContain('The organizer changed this meeting.');
  view.rerender(<CalendarEventEditor {...props} occurrence={occurrence(vilnius)} source={source} />);
  expect(view.find('[role="note"]')).toBeNull();
});

describe('a time zone typed as a city', () => {
  const leave = (field: Element) => act(() => { field.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
  // Breaks: the field asks for a city, and "new york" ends in "Unsupported timezone" on Save (LT-126).
  it('becomes its zone when the field is left, or on Enter', () => {
    const view = render(<CalendarEventEditor {...props} />); const field = view.byLabel('Event time zone')!;
    typeInto(field, 'new york'); leave(field);
    expect(value(view, 'Event time zone')).toBe('America/New_York');
    typeInto(field, 'tokyo'); act(() => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true })); });
    expect(value(view, 'Event time zone')).toBe('tokyo');
    act(() => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(value(view, 'Event time zone')).toBe('Asia/Tokyo');
  });
  // Breaks: a place that is not known, or one of several, is taken or refused without a word.
  it('says when no place or more than one fits, until something else is typed', () => {
    const view = render(<CalendarEventEditor {...props} />); const field = view.byLabel('Event time zone')!;
    typeInto(field, 'Moon base'); leave(field);
    expect(view.container.textContent).toContain('No time zone found for “Moon base”.');
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(field.getAttribute('aria-describedby')!.split(' ').at(-1)!)?.textContent).toContain('Moon base');
    typeInto(field, 'san'); expect(view.container.textContent).not.toContain('Moon base');
    leave(field); expect(view.container.textContent).toContain('Several time zones fit “san”. Choose one from the list.'); expect(value(view, 'Event time zone')).toBe('san');
    typeInto(field, ''); leave(field); expect(view.container.textContent).not.toContain('Several time zones'); expect(field.hasAttribute('aria-invalid')).toBe(false);
  });
  // Breaks: Save sends the event off with a zone nobody knows, and a second, other sentence stands under the first.
  it('keeps the form from being saved while the place is not known', () => {
    const view = render(<CalendarEventEditor {...props} />); const field = view.byLabel('Event time zone') as HTMLInputElement;
    typeInto(field, 'Moon base'); act(() => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(field.validationMessage).toBe('No time zone found for “Moon base”.');
    expect(field.checkValidity()).toBe(false);
    typeInto(field, 'san'); expect(field.checkValidity()).toBe(true);
    leave(field); expect(field.checkValidity()).toBe(false);
    typeInto(field, 'tokyo'); leave(field);
    expect(field.checkValidity()).toBe(true); expect(value(view, 'Event time zone')).toBe('Asia/Tokyo');
  });
  // Breaks: looking at the field renames the zone of an event nobody changed, and it asks to be saved.
  it('leaves a zone nobody touched alone', () => {
    const view = render(<CalendarEventEditor {...props} preferences={{ ...preferences, timeZone: 'Etc/UTC' }} />); const field = view.byLabel('Event time zone')!;
    act(() => { (field as HTMLInputElement).focus(); }); leave(field);
    expect(value(view, 'Event time zone')).toBe('Etc/UTC');
  });
});

describe('an event from another time zone', () => {
  // Breaks: a user in India sees 10:30 for a meeting that is at 13:00 on their clock.
  it('is shown on the user\'s own clock, with the event\'s time beside it', () => {
    const view = render(<CalendarEventEditor {...props} occurrence={occurrence(vilnius)} />);
    expect(value(view, 'Event start')).toBe('2026-10-21T13:00');
    expect(value(view, 'Event end')).toBe('2026-10-21T14:00');
    expect(value(view, 'Event time zone')).toBe('Asia/Kolkata');
    expect(view.container.textContent).toContain(`Event time: ${clock('10:30')} Europe/Vilnius`);
  });

  // Breaks: opening and saving it moves a repeating meeting to the user's own zone, an hour off after the clocks change.
  it('keeps its own zone when saved, also with a new time', async () => {
    const view = render(<CalendarEventEditor {...props} occurrence={occurrence(vilnius)} />);
    typeInto(view.byLabel('Event start'), '2026-10-21T13:30');
    expect(await save(view)).toMatchObject({ startMs: at('2026-10-21T08:00'), timeZone: 'Europe/Vilnius' });
  });

  // Breaks: saving an imported event with a new title takes its Join button away.
  it('keeps the meeting link it was imported with', async () => {
    const view = render(<CalendarEventEditor {...props} occurrence={occurrence({ ...vilnius, meetingUrl: 'https://zoom.us/j/1' })} />);
    typeInto(view.byLabel('Event title'), 'New title');
    expect(await save(view)).toMatchObject({ title: 'New title', meetingUrl: 'https://zoom.us/j/1' });
  });

  // Breaks: choosing a zone on purpose is ignored, or changes the time the user reads in the field.
  it('takes the zone the user chooses, and reads the fields in it', async () => {
    const view = render(<CalendarEventEditor {...props} occurrence={occurrence(vilnius)} />);
    typeInto(view.byLabel('Event time zone'), 'Asia/Tokyo');
    expect(view.container.textContent).not.toContain('Event time:');
    expect(await save(view)).toMatchObject({ startMs: at('2026-10-21T04:00'), endMs: at('2026-10-21T05:00'), timeZone: 'Asia/Tokyo' });
  });

  // Breaks: "Event time: 07:30 UTC" stands under the time, or the weekday boxes of a series in UTC read as the user's days.
  it('does not show UTC as the event\'s own time, but says that the days are in UTC', () => {
    const utc = { ...vilnius, timeZone: 'UTC', startMs: at('2026-10-19T20:00'), endMs: at('2026-10-19T21:00'), recurrence: { frequency: 'weekly' as const, interval: 1, weekDays: [1] } };
    const view = render(<CalendarEventEditor {...props} occurrence={occurrence(utc)} />);
    choose(view, 'Event edit scope', 'series');
    expect(view.container.textContent).not.toContain('Event time:');
    expect(view.container.textContent).toContain('Repeat on (days in UTC)');
  });

  // Breaks: the weekday boxes of a series read as the user's days while they mean the event's.
  it('says whose days a series repeats on, and keeps its dates in scope changes', async () => {
    const late = { ...vilnius, startMs: at('2026-10-19T20:00'), endMs: at('2026-10-19T21:00'), recurrence: { frequency: 'weekly' as const, interval: 1, weekDays: [1] } };
    const view = render(<CalendarEventEditor {...props} occurrence={occurrence(late, at('2026-10-26T21:00'))} />);
    choose(view, 'Event edit scope', 'series');
    expect(value(view, 'Event start')).toBe('2026-10-20T01:30');
    expect(view.container.textContent).toContain('Repeat on (days in Europe/Vilnius)');
    expect((view.byLabel('Repeat on Mon') as HTMLInputElement).checked).toBe(true);
    expect(await save(view)).toMatchObject({ startMs: late.startMs, timeZone: 'Europe/Vilnius', recurrence: { weekDays: [1] } });
  });

  // Breaks: a whole-day event abroad moves to the day before or after.
  it('keeps the dates of a whole day, in its own zone', async () => {
    const day = { ...vilnius, allDay: true, startDate: '2026-10-21', endDate: '2026-10-22', startMs: at('2026-10-20T21:00'), endMs: at('2026-10-21T21:00') };
    const view = render(<CalendarEventEditor {...props} occurrence={occurrence(day)} />);
    expect([value(view, 'Event start'), value(view, 'Event end')]).toEqual(['2026-10-21', '2026-10-21']);
    expect(await save(view)).toMatchObject({ startDate: '2026-10-21', endDate: '2026-10-22', startMs: day.startMs, timeZone: 'Europe/Vilnius' });
  });
});

describe('the reminder of a new event', () => {
  // Breaks: a new event has no reminder unless the user remembers to set one.
  it('starts with the default, and None for a whole day', async () => {
    const view = render(<CalendarEventEditor {...props} />);
    expect(value(view, 'Event reminder')).toBe('10');
    allDay(view); expect(value(view, 'Event reminder')).toBe('none');
    allDay(view); expect(value(view, 'Event reminder')).toBe('10');
    typeInto(view.byLabel('Event title'), 'Call'); expect((await save(view))!.reminderMinutes).toBe(10);
  });

  // Breaks: the user's own choice is replaced by the default.
  it('keeps the choice made, None included', async () => {
    const view = render(<CalendarEventEditor {...props} preferences={{ ...preferences, defaultReminderMinutes: 30 }} />);
    expect(value(view, 'Event reminder')).toBe('30');
    choose(view, 'Event reminder', 'none'); allDay(view); allDay(view);
    expect(value(view, 'Event reminder')).toBe('none');
    typeInto(view.byLabel('Event title'), 'Call'); expect((await save(view))!.reminderMinutes).toBeNull();
  });

  // Breaks: editing an event without a reminder adds one, or an imported 45-minute reminder reads as None.
  it('shows an existing event\'s own reminder', () => {
    const none = render(<CalendarEventEditor {...props} occurrence={occurrence(vilnius)} />);
    expect(value(none, 'Event reminder')).toBe('none'); none.unmount();
    const view = render(<CalendarEventEditor {...props} occurrence={occurrence({ ...vilnius, reminderMinutes: 45 })} />);
    expect(value(view, 'Event reminder')).toBe('45');
    expect(view.container.textContent).toContain('45 min before');
  });
});

describe('a meeting from an invitation', () => {
  // Breaks: the form offers to change a time or a title the organizer never hears about.
  it('offers only the reminder, the calendar, busy and private notes', async () => {
    const view = render(<CalendarEventEditor {...props} occurrence={occurrence(vilnius)} source={source} />);
    for (const label of ['Event title', 'Event start', 'Event end', 'Event time zone', 'Event location', 'Event description', 'Event status', 'Event recurrence']) expect(view.byLabel(label)).toBeNull();
    expect(view.container.textContent).toContain('Vilnius sync');
    expect(view.container.textContent).toContain(`Organizer time: ${clock('10:30')} Europe/Vilnius`);
    expect(view.container.textContent).toContain('The organizer sets the title, time and place.');
    expect(document.activeElement).toBe(view.find('[role="dialog"]'));
    choose(view, 'Event reminder', '30'); typeInto(view.byLabel('Private notes'), 'Ask about the budget');
    toggle(view.all('label').find(label => label.textContent?.trim() === 'Show as busy')!.querySelector('input'));
    expect(await save(view)).toMatchObject({ id: 'meeting', calendarId: 'personal', title: 'Vilnius sync', startMs: vilnius.startMs, endMs: vilnius.endMs, timeZone: 'Europe/Vilnius', reminderMinutes: 30, busy: false, privateNotes: 'Ask about the budget' });
  });

  it('lets a series be changed as a whole without showing its rule', async () => {
    const series = { ...vilnius, privateNotes: 'Old note', recurrence: { frequency: 'weekly' as const, interval: 1 } };
    const view = render(<CalendarEventEditor {...props} occurrence={occurrence(series)} source={source} />);
    choose(view, 'Event edit scope', 'series');
    expect(view.byLabel('Recurrence interval')).toBeNull();
    expect(value(view, 'Private notes')).toBe('Old note');
    typeInto(view.byLabel('Private notes'), '  ');
    const input = await save(view);
    expect(input).toMatchObject({ scope: 'series', recurrence: { frequency: 'weekly', interval: 1 } });
    expect(input).not.toHaveProperty('privateNotes');
  });
});

// THE regression: "Repeat on" kept the weekday the form was opened with, so a weekly event for another day was
// refused with "The start date must match one of the weekly recurrence days".
describe('the day a weekly event repeats on', () => {
  const ticked = (view: View) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].filter(day => (view.byLabel(`Repeat on ${day}`) as HTMLInputElement).checked);
  const days = async (view: View) => (await save(view))?.recurrence?.weekDays;
  const fresh = () => { const view = render(<CalendarEventEditor {...props} startMinute={600} />); typeInto(view.byLabel('Event title'), 'Choir'); choose(view, 'Event recurrence', 'weekly'); return view; };
  const series = (over: Partial<LocalCalendarEvent>, weekDays: number[]) => { const event = { ...vilnius, recurrence: { frequency: 'weekly' as const, interval: 1, weekDays }, ...over }; const view = render(<CalendarEventEditor {...props} occurrence={occurrence(event)} />); choose(view, 'Event edit scope', 'series'); return view; };

  it('follows the start of a new event, timed or all day', async () => {
    const view = fresh(); expect(ticked(view)).toEqual(['Wed']);
    typeInto(view.byLabel('Event start'), '2027-01-05T18:00'); expect(ticked(view)).toEqual(['Tue']);
    expect(await days(view)).toEqual([2]);
    allDay(view); typeInto(view.byLabel('Event start'), '2027-01-09'); expect(ticked(view)).toEqual(['Sat']);
    expect(await days(view)).toEqual([6]);
  });

  // Breaks: the days somebody ticked are thrown away when they correct the date.
  it('stays as the user ticked it', async () => {
    const view = fresh(); toggle(view.byLabel('Repeat on Fri')); expect(ticked(view)).toEqual(['Wed', 'Fri']);
    typeInto(view.byLabel('Event start'), '2027-01-08T18:00'); expect(ticked(view)).toEqual(['Wed', 'Fri']);
    toggle(view.byLabel('Repeat on Wed')); expect(await days(view)).toEqual([5]);
  });

  // Breaks: a series on several days loses all but one when its start is moved.
  it('keeps the several days a series has, and moves the only one along', async () => {
    const several = series({}, [3, 5]); typeInto(several.byLabel('Event start'), '2026-10-23T13:00'); expect(ticked(several)).toEqual(['Wed', 'Fri']);
    expect(await days(several)).toEqual([3, 5]); cleanup();
    const one = series({}, [3]); typeInto(one.byLabel('Event start'), '2026-10-22T13:00'); expect(ticked(one)).toEqual(['Thu']);
    expect(await days(one)).toEqual([4]);
  });

  // Breaks: the start of a week in another zone. Monday 00:30 in Vilnius is still Sunday in New York, and the form shows Monday 03:00 in India.
  it('is the day in the zone the event is saved in, not the one on screen', async () => {
    const start = at('2026-10-19T00:30'); const newYork = { timeZone: 'America/New_York', startMs: start, endMs: start + 3_600_000 };
    const view = series(newYork, [0]);
    expect(value(view, 'Event start')).toBe('2026-10-19T06:00'); expect(ticked(view)).toEqual(['Sun']);
    expect(view.container.textContent).toContain('Repeat on (days in ');
    expect(await days(view)).toEqual([0]);
    // An hour later it is still Sunday there; half a day later it is Monday in both.
    typeInto(view.byLabel('Event start'), '2026-10-19T07:00'); expect(ticked(view)).toEqual(['Sun']);
    typeInto(view.byLabel('Event start'), '2026-10-19T18:00'); expect(ticked(view)).toEqual(['Mon']);
    // On a zone chosen here, the days are the ones on screen, also while its name is being typed.
    typeInto(view.byLabel('Event start'), '2026-10-19T06:00'); typeInto(view.byLabel('Event time zone'), 'Asia/Kol'); expect(ticked(view)).toEqual(['Mon']);
    typeInto(view.byLabel('Event time zone'), 'Asia/Kolkata'); expect(await days(view)).toEqual([1]);
  });

  // Breaks: closing an event that was only looked at asks about unsaved changes.
  it('changes nothing by itself: an event opened and closed has no unsaved changes', async () => {
    for (const weekDays of [[3], [3, 5]]) {
      props.onClose.mockClear(); const view = series({}, weekDays);
      choose(view, 'Event edit scope', 'occurrence'); choose(view, 'Event edit scope', 'series');
      typeInto(view.byLabel('Event start'), '2026-10-22T13:00'); typeInto(view.byLabel('Event start'), '2026-10-21T13:00');
      expect(holdsUnsavedText()).toBe(false);
      typeInto(view.byLabel('Event start'), '2026-10-22T13:00'); expect(holdsUnsavedText()).toBe(true); cleanup();
    }
  });

  // Breaks: an empty date field throws while it is typed, and the whole form is gone.
  it('ticks no day while the start is empty', () => {
    const view = fresh(); typeInto(view.byLabel('Event start'), ''); expect(ticked(view)).toEqual([]);
  });
});

