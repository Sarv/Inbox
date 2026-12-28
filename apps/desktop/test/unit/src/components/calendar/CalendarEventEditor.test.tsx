// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CalendarEventEditor } from '../../../../../src/components/calendar/CalendarEventEditor';
import type { LocalCalendar, LocalCalendarAPI, LocalCalendarEvent, LocalCalendarEventInput, LocalCalendarOccurrence, LocalCalendarPreferences } from '../../../../../src/types/local-calendar';
import { act, cleanup, fire, render, settle, toggle, typeInto } from '../../../../helpers/render';

const calendar: LocalCalendar = { id: 'personal', name: 'Personal', color: '#2563eb', provider: 'local', visible: true, blocksAvailability: true, isDefault: true };
const preferences: LocalCalendarPreferences = { timeZone: 'Asia/Kolkata', workingDays: [1, 2, 3, 4, 5], workingStart: '09:00', workingEnd: '17:00', durationMinutes: 30, bufferBeforeMinutes: 0, bufferAfterMinutes: 0, minimumNoticeMinutes: 0, slotIntervalMinutes: 15 };
const confirm = vi.hoisted(() => vi.fn(async (_options: { message: string }) => false));
vi.mock('../../../../../src/store/confirm-service', () => ({ requestConfirm: confirm }));
const saveEvent = vi.fn<LocalCalendarAPI['saveEvent']>();
const onSaved = vi.fn();
const onClose = vi.fn();
const baseProps = { calendars: [calendar], preferences, date: '2026-10-21', onSaved, onClose };
function button(view: ReturnType<typeof render>, text: string) { return view.all('button').find(item => item.textContent?.trim() === text) ?? null; }
function value(view: ReturnType<typeof render>, label: string) { return (view.byLabel(label) as HTMLInputElement).value; }

beforeEach(() => {
  vi.clearAllMocks();
  saveEvent.mockImplementation(async input => ({ success: true, data: { ...input, id: input.id ?? 'created', updatedAt: Date.now() } }));
  Object.assign(window, { electronAPI: { calendar: { saveEvent } } });
});
afterEach(cleanup);

describe('CalendarEventEditor', () => {
  it('prefills a clicked timeline minute and saves it in the chosen calendar time zone', async () => {
    const view = render(<CalendarEventEditor {...baseProps} startMinute={14 * 60 + 30} />);
    expect(value(view, 'Event start')).toBe('2026-10-21T14:30');
    expect(value(view, 'Event end')).toBe('2026-10-21T15:30');
    typeInto(view.byLabel('Event title'), 'Afternoon review'); fire(button(view, 'Save event'), 'click'); await settle();
    expect(saveEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ startMs: Date.parse('2026-10-21T09:00Z'), endMs: Date.parse('2026-10-21T10:00Z'), timeZone: 'Asia/Kolkata' }));
    expect(onSaved).toHaveBeenCalledOnce();
  });

  // Breaks: what was typed under one label is saved as another, or not at all.
  it('saves every field as it was filled in', async () => {
    const view = render(<CalendarEventEditor {...baseProps} calendars={[calendar, { ...calendar, id: 'other', name: 'Other', isDefault: false }]} startMinute={600} />);
    const choose = (label: string, option: string) => { const field = view.byLabel(label) as HTMLSelectElement; act(() => { field.value = option; field.dispatchEvent(new Event('change', { bubbles: true })); }); };
    typeInto(view.byLabel('Event title'), 'Review'); typeInto(view.byLabel('Event location'), 'Room 4'); typeInto(view.byLabel('Event description'), 'Bring numbers');
    choose('Event calendar', 'other'); choose('Event status', 'tentative'); choose('Event reminder', 'none');
    toggle(view.all('label').find(label => label.textContent?.trim() === 'Show as busy')!.querySelector('input'));
    choose('Event recurrence', 'weekly'); typeInto(view.byLabel('Recurrence interval'), '2'); toggle(view.byLabel('Repeat on Fri')); typeInto(view.byLabel('Recurrence until'), '2026-12-31');
    fire(button(view, 'Save event'), 'click'); await settle();
    expect(saveEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: 'Review', location: 'Room 4', description: 'Bring numbers', calendarId: 'other', status: 'tentative', busy: false, reminderMinutes: null, recurrence: expect.objectContaining({ frequency: 'weekly', interval: 2, weekDays: [3, 5], until: '2026-12-31' }) }));
  });

  // Breaks: a monthly event on the 31st does not come in April, and nothing said so (audit CAL-D23).
  it('says which months a monthly event leaves out', () => {
    const view = render(<CalendarEventEditor {...baseProps} date="2026-10-31" startMinute={600} />);
    const recurrence = view.byLabel('Event recurrence') as HTMLSelectElement; act(() => { recurrence.value = 'monthly'; recurrence.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(view.container.textContent).toContain('Months without a 31st are skipped.');
    typeInto(view.byLabel('Event start'), '2026-10-05T10:00'); expect(view.container.textContent).not.toContain('are skipped');
    toggle(view.all('label').find(label => label.textContent?.trim() === 'All day')!.querySelector('input'));
    typeInto(view.byLabel('Event start'), '2026-10-30'); expect(view.container.textContent).toContain('Months without a 30th are skipped.');
  });

  it('opens a new all-day event on only the clicked date and saves its exclusive end in the calendar time zone', async () => {
    const view = render(<CalendarEventEditor {...baseProps} initialAllDay />);
    expect((view.byLabel('Event start') as HTMLInputElement).type).toBe('date');
    expect((view.byLabel('Event end') as HTMLInputElement).type).toBe('date');
    expect(value(view, 'Event start')).toBe('2026-10-21');
    expect(value(view, 'Event end')).toBe('2026-10-21');
    typeInto(view.byLabel('Event title'), 'Company holiday'); fire(button(view, 'Save event'), 'click'); await settle();
    expect(saveEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ allDay: true, startDate: '2026-10-21', endDate: '2026-10-22', startMs: Date.parse('2026-10-20T18:30Z'), endMs: Date.parse('2026-10-21T18:30Z'), timeZone: 'Asia/Kolkata' }));
  });

  it('uses the existing event type instead of the all-day creation default when editing', async () => {
    const event: LocalCalendarEvent = { id: 'timed', calendarId: calendar.id, title: 'Timed meeting', description: '', location: '', startMs: Date.parse('2026-10-21T10:00Z'), endMs: Date.parse('2026-10-21T11:00Z'), timeZone: 'UTC', allDay: false, busy: true, status: 'confirmed', reminderMinutes: null, updatedAt: 0 };
    const occurrence: LocalCalendarOccurrence = { eventId: event.id, occurrenceId: `${event.id}:${event.startMs}`, startMs: event.startMs, endMs: event.endMs, event };
    const view = render(<CalendarEventEditor {...baseProps} occurrence={occurrence} initialAllDay />);
    expect((view.byLabel('Event start') as HTMLInputElement).type).toBe('datetime-local');
    // Changed deliberately (audit calendar-6): 10:00 UTC is shown on the user's own clock.
    expect(value(view, 'Event start')).toBe('2026-10-21T15:30');
    fire(button(view, 'Save event'), 'click'); await settle();
    expect(saveEvent).toHaveBeenCalledWith(expect.objectContaining({ allDay: false, startMs: event.startMs, endMs: event.endMs }));
  });

  it('rolls a late clicked time across midnight without creating a negative event duration', async () => {
    const view = render(<CalendarEventEditor {...baseProps} startMinute={23 * 60 + 30} />);
    expect(value(view, 'Event start')).toBe('2026-10-21T23:30');
    expect(value(view, 'Event end')).toBe('2026-10-22T00:30');
    typeInto(view.byLabel('Event title'), 'Late meeting'); fire(button(view, 'Save event'), 'click'); await settle();
    const input = saveEvent.mock.calls[0]![0]; expect(input.endMs - input.startMs).toBe(3_600_000);
  });

  it.each([undefined, -1, 1440, 90.5, Number.NaN])('uses the morning default for an absent or invalid timeline minute (%s)', minute => {
    const view = render(<CalendarEventEditor {...baseProps} startMinute={minute} />);
    expect(value(view, 'Event start')).toBe('2026-10-21T09:00');
    expect(value(view, 'Event end')).toBe('2026-10-21T10:00');
  });

  it('keeps an existing event exact instant when a timeline default is also present', async () => {
    const event: LocalCalendarEvent = { id: 'fold', calendarId: calendar.id, title: 'Repeated hour', description: '', location: '', startMs: Date.parse('2026-11-01T06:30Z'), endMs: Date.parse('2026-11-01T07:30Z'), timeZone: 'America/New_York', allDay: false, busy: true, status: 'confirmed', reminderMinutes: null, updatedAt: 0 };
    const occurrence: LocalCalendarOccurrence = { eventId: event.id, occurrenceId: `${event.id}:${event.startMs}`, startMs: event.startMs, endMs: event.endMs, event };
    const view = render(<CalendarEventEditor {...baseProps} occurrence={occurrence} startMinute={600} />);
    // Changed deliberately (audit calendar-6): the later 01:30 in New York, on the user's own clock.
    expect(value(view, 'Event start')).toBe('2026-11-01T12:00');
    fire(button(view, 'Save event'), 'click'); await settle();
    expect(saveEvent).toHaveBeenCalledWith(expect.objectContaining({ startMs: event.startMs, endMs: event.endMs, timeZone: event.timeZone }));
  });

  it('keeps occurrence scope and dates intact if switching scopes encounters an incomplete time zone', async () => {
    const event: LocalCalendarEvent = { id: 'weekly', calendarId: calendar.id, title: 'Weekly planning', description: '', location: '', startMs: Date.parse('2026-10-14T10:00Z'), endMs: Date.parse('2026-10-14T11:00Z'), timeZone: 'UTC', allDay: false, busy: true, status: 'confirmed', reminderMinutes: null, recurrence: { frequency: 'weekly', interval: 1 }, updatedAt: 0 };
    const occurrence: LocalCalendarOccurrence = { eventId: event.id, occurrenceId: `${event.id}:later`, startMs: Date.parse('2026-10-21T10:00Z'), endMs: Date.parse('2026-10-21T11:00Z'), event };
    const view = render(<CalendarEventEditor {...baseProps} occurrence={occurrence} />);
    typeInto(view.byLabel('Event title'), 'Keep my weekly draft');
    typeInto(view.byLabel('Event time zone'), 'America/');
    const scope = view.byLabel('Event edit scope') as HTMLSelectElement;
    act(() => { scope.value = 'series'; scope.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(scope.value).toBe('occurrence');
    // Changed deliberately (audit calendar-6): shown on the user's own clock.
    expect(value(view, 'Event start')).toBe('2026-10-21T15:30');
    expect(value(view, 'Event end')).toBe('2026-10-21T16:30');
    expect(view.find('[role="alert"]')?.textContent).toContain('Enter a valid time zone');
    expect(saveEvent).not.toHaveBeenCalled();
    typeInto(view.byLabel('Event time zone'), 'UTC');
    act(() => { scope.value = 'series'; scope.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(value(view, 'Event start')).toBe('2026-10-14T10:00');
    expect(view.find('[role="alert"]')).toBeNull();
    fire(button(view, 'Save event'), 'click'); await settle();
    expect(saveEvent).toHaveBeenCalledWith(expect.objectContaining({ id: event.id, scope: 'series', title: 'Keep my weekly draft', startMs: event.startMs, endMs: event.endMs }));
  });

  const utc = { ...preferences, timeZone: 'UTC' };
  const times = (view: ReturnType<typeof render>) => [value(view, 'Event start'), value(view, 'Event end')];
  const allDay = (view: ReturnType<typeof render>) => toggle(view.all('label').find(label => label.textContent?.trim() === 'All day')!.querySelector('input'));

  // Breaks: moving a 9:00 event to 15:00 ends in "The event end must be after its start" until the end is typed too.
  it('keeps the length when the start moves, over midnight and to another day as well', () => {
    const view = render(<CalendarEventEditor {...baseProps} preferences={utc} startMinute={540} />);
    typeInto(view.byLabel('Event end'), '2026-10-21T10:30');
    typeInto(view.byLabel('Event start'), '2026-10-21T15:00'); expect(times(view)).toEqual(['2026-10-21T15:00', '2026-10-21T16:30']);
    typeInto(view.byLabel('Event start'), '2026-10-24T23:30'); expect(times(view)).toEqual(['2026-10-24T23:30', '2026-10-25T01:00']);
  });
  // Breaks: a half-typed date (the field is empty then), or a time the clocks skip, throws away the length.
  it('keeps the length across an incomplete start', () => {
    const view = render(<CalendarEventEditor {...baseProps} preferences={{ ...preferences, timeZone: 'America/New_York' }} date="2026-03-07" startMinute={150} />);
    typeInto(view.byLabel('Event start'), '2026-03-08T02:30'); expect(times(view)).toEqual(['2026-03-08T02:30', '2026-03-07T03:30']);
    typeInto(view.byLabel('Event start'), '2026-03-09T02:30'); expect(value(view, 'Event end')).toBe('2026-03-09T03:30');
    typeInto(view.byLabel('Event end'), '2026-03-09T04:30'); typeInto(view.byLabel('Event start'), ''); expect(value(view, 'Event end')).toBe('2026-03-09T04:30');
    typeInto(view.byLabel('Event start'), '2026-03-10T08:00'); expect(value(view, 'Event end')).toBe('2026-03-10T10:00');
    // An end typed while there was no start is the one that counts.
    typeInto(view.byLabel('Event start'), ''); typeInto(view.byLabel('Event end'), '2026-03-10T12:00'); typeInto(view.byLabel('Event start'), '2026-03-10T11:30'); expect(value(view, 'Event end')).toBe('2026-03-10T12:00');
  });
  // Breaks: the end the user typed first is replaced when they come to the start.
  it('leaves an end alone that was typed first', () => {
    const view = render(<CalendarEventEditor {...baseProps} preferences={utc} startMinute={14 * 60} />);
    typeInto(view.byLabel('Event end'), '2026-10-21T11:00'); typeInto(view.byLabel('Event start'), '2026-10-21T09:00');
    expect(times(view)).toEqual(['2026-10-21T09:00', '2026-10-21T11:00']);
    typeInto(view.byLabel('Event end'), '2026-10-21T08:00'); typeInto(view.byLabel('Event start'), '2026-10-21T10:00');
    expect(times(view)).toEqual(['2026-10-21T10:00', '2026-10-21T11:00']);
  });
  it('keeps the number of days when the first one moves', () => {
    const view = render(<CalendarEventEditor {...baseProps} initialAllDay />);
    typeInto(view.byLabel('Event end'), '2026-10-23'); typeInto(view.byLabel('Event start'), '2026-10-30'); expect(times(view)).toEqual(['2026-10-30', '2026-11-01']);
    typeInto(view.byLabel('Event end'), '2026-10-28'); typeInto(view.byLabel('Event start'), '2026-10-26'); expect(times(view)).toEqual(['2026-10-26', '2026-10-28']);
    typeInto(view.byLabel('Event start'), ''); expect(value(view, 'Event end')).toBe('2026-10-28');
  });

  // Breaks: ticking "All day" and unticking it moves a 15:00 meeting to 09:00.
  it('gives the times back when All day is taken off again', () => {
    const view = render(<CalendarEventEditor {...baseProps} preferences={utc} startMinute={15 * 60} />);
    allDay(view); expect(times(view)).toEqual(['2026-10-21', '2026-10-21']);
    typeInto(view.byLabel('Event start'), '2026-10-22'); allDay(view); expect(times(view)).toEqual(['2026-10-22T15:00', '2026-10-22T16:00']);
    // An event until midnight is one day long, not two.
    typeInto(view.byLabel('Event start'), '2026-10-22T23:00'); expect(times(view)[1]).toBe('2026-10-23T00:00');
    allDay(view); expect(times(view)).toEqual(['2026-10-22', '2026-10-22']);
    allDay(view); expect(times(view)).toEqual(['2026-10-22T23:00', '2026-10-23T00:00']); view.unmount();
    // One that never had times gets the morning.
    const whole = render(<CalendarEventEditor {...baseProps} initialAllDay />); allDay(whole); expect(times(whole)).toEqual(['2026-10-21T09:00', '2026-10-21T10:00']);
  });

  // Breaks: a user in India must know the exact spelling of a zone, or finds only Asia/Calcutta.
  it('offers the time zones by their current names, made when the field is used', async () => {
    const view = render(<CalendarEventEditor {...baseProps} preferences={{ ...preferences, timeZone: 'Asia/Calcutta' }} />);
    const field = view.byLabel('Event time zone') as HTMLInputElement; const options = () => [...document.getElementById(field.getAttribute('list')!)!.querySelectorAll('option')];
    expect(field.value).toBe('Asia/Kolkata'); expect(options()).toHaveLength(0);
    act(() => field.focus());
    expect(options().length).toBeGreaterThan(300);
    expect(options().find(option => option.value === 'Asia/Kolkata')?.textContent).toBe('Kolkata · GMT+5:30');
    // Breaks: "new york" finds nothing in the list, whose names have an underscore.
    expect(options().find(option => option.value === 'America/New_York')?.textContent).toMatch(/^New York · /);
    expect(options().some(option => option.value === 'Asia/Calcutta')).toBe(false);
    typeInto(field, 'Asia/Tokyo'); typeInto(view.byLabel('Event title'), 'Call'); fire(button(view, 'Save event'), 'click'); await settle();
    expect(saveEvent).toHaveBeenCalledWith(expect.objectContaining({ timeZone: 'Asia/Tokyo' }));
  });

  // Breaks: deleting a single event asks about an "occurrence", as if there were more of it.
  it.each([
    ['Delete this event?', {}, 'series'], ['Delete this event occurrence?', { recurrence: { frequency: 'weekly' as const, interval: 1 } }, 'occurrence'], ['Delete this entire recurring series?', { recurrence: { frequency: 'weekly' as const, interval: 1 } }, 'series'],
  ])('asks "%s"', async (message, extra, scope) => {
    const event: LocalCalendarEvent = { id: 'x', calendarId: calendar.id, title: 'X', description: '', location: '', startMs: Date.parse('2026-10-21T10:00Z'), endMs: Date.parse('2026-10-21T11:00Z'), timeZone: 'UTC', allDay: false, busy: true, status: 'confirmed', reminderMinutes: null, updatedAt: 0, ...extra };
    const view = render(<CalendarEventEditor {...baseProps} occurrence={{ eventId: 'x', occurrenceId: 'x:1', startMs: event.startMs, endMs: event.endMs, event }} />);
    const field = view.byLabel('Event edit scope') as HTMLSelectElement | null;
    if (field) act(() => { field.value = scope; field.dispatchEvent(new Event('change', { bubbles: true })); });
    fire(button(view, 'Delete event'), 'click'); await settle();
    expect(confirm.mock.calls[0]![0].message).toBe(message);
  });

  // Breaks: a series with changed meetings cannot be given another schedule, or those changes are lost without a question.
  it('asks before a new schedule loses meetings changed one by one', async () => {
    const event: LocalCalendarEvent = { id: 'daily', calendarId: calendar.id, title: 'Daily', description: '', location: '', startMs: Date.parse('2026-10-21T10:00Z'), endMs: Date.parse('2026-10-21T11:00Z'), timeZone: 'UTC', allDay: false, busy: true, status: 'confirmed', reminderMinutes: null, recurrence: { frequency: 'daily', interval: 1 }, updatedAt: 0 };
    const view = render(<CalendarEventEditor {...baseProps} occurrence={{ eventId: 'daily', occurrenceId: 'daily:1', startMs: event.startMs, endMs: event.endMs, event }} />);
    const lost = { success: false as const, error: 'Those changes will be lost.', code: 'CHANGED_MEETINGS_LOST' };
    const save = async () => { fire(button(view, 'Save event'), 'click'); await settle(); };
    // Not: nothing is saved, and the form stays open.
    saveEvent.mockResolvedValueOnce(lost); await save();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'Those changes will be lost. Continue?', destructive: true }));
    expect(saveEvent).toHaveBeenCalledOnce(); expect(onSaved).not.toHaveBeenCalled();
    expect(button(view, 'Save event')!.hasAttribute('disabled')).toBe(false);
    // Yes: the same change again, with the user's agreement.
    saveEvent.mockResolvedValueOnce(lost); confirm.mockResolvedValueOnce(true); await save();
    expect(saveEvent.mock.calls[2]![0]).toEqual({ ...saveEvent.mock.calls[1]![0], dropChangedMeetings: true });
    expect(onSaved).toHaveBeenCalledOnce();
    // Any other refusal is only shown.
    saveEvent.mockResolvedValueOnce({ success: false, error: 'Those changes will be lost.' }); await save();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(view.container.ownerDocument.body.textContent).toContain('Those changes will be lost.');
  });

  it('returns keyboard focus to the opener when the modal is dismissed', () => {
    const opener = document.createElement('button'); opener.textContent = 'Create a meeting'; document.body.appendChild(opener); opener.focus();
    const view = render(<CalendarEventEditor {...baseProps} />);
    expect(document.activeElement).toBe(view.byLabel('Event title'));
    fire(view.byLabel('Event title'), 'keydown', { key: 'Escape' }); expect(onClose).toHaveBeenCalledOnce();
    view.unmount(); expect(document.activeElement).toBe(opener); opener.remove();
  });

  it('locks the draft while saving and prevents duplicate submits or dismissal before completion', async () => {
    let submitted!: LocalCalendarEventInput;
    let finish!: (result: Awaited<ReturnType<LocalCalendarAPI['saveEvent']>>) => void;
    saveEvent.mockImplementation(input => { submitted = input; return new Promise(done => { finish = done; }); });
    const view = render(<CalendarEventEditor {...baseProps} />);
    typeInto(view.byLabel('Event title'), 'Keep this draft'); fire(button(view, 'Save event'), 'click');
    expect((view.byLabel('Event title')?.closest('fieldset') as HTMLFieldSetElement).disabled).toBe(true);
    expect(document.activeElement).toBe(view.find('[role="dialog"]'));
    fire(view.find('form'), 'submit'); fire(view.byLabel('Event title'), 'keydown', { key: 'Escape' });
    expect(saveEvent).toHaveBeenCalledOnce(); expect(onClose).not.toHaveBeenCalled();
    await act(async () => finish({ success: true, data: { ...submitted, id: 'created', updatedAt: 0 } }));
    expect(onSaved).toHaveBeenCalledOnce();
  });
});
