// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { reminderChoices, reminderLabel } from '../../../../../src/components/calendar/calendar-view';
import { CalendarSettings } from '../../../../../src/components/calendar/CalendarSettings';
import type { LocalCalendar, LocalCalendarAPI, LocalCalendarPreferences } from '../../../../../src/types/local-calendar';
import { act, cleanup, fire, render, settle, toggle, typeInto } from '../../../../helpers/render';

const calendar: LocalCalendar = { id: 'personal', name: 'Personal', color: '#2563eb', provider: 'local', visible: true, blocksAvailability: true, isDefault: true };
const preferences: LocalCalendarPreferences = { timeZone: 'UTC', workingDays: [1, 2, 3, 4, 5], workingStart: '09:00', workingEnd: '17:00', durationMinutes: 30, bufferBeforeMinutes: 0, bufferAfterMinutes: 0, minimumNoticeMinutes: 0, slotIntervalMinutes: 15 };
const savePreferences = vi.fn<LocalCalendarAPI['savePreferences']>(async input => ({ success: true, data: input }));
const props = { calendars: [calendar], preferences, onClose: vi.fn(), onSaved: vi.fn() };

beforeEach(() => { vi.clearAllMocks(); Object.assign(window, { electronAPI: { calendar: { savePreferences } } }); });
afterEach(cleanup);

describe('the default reminder preference', () => {
  // Breaks: the user cannot turn reminders for new meetings off or change when they come.
  it.each([['none', null], ['30', 30], ['0', 0]])('saves %s', async (choice, saved) => {
    const view = render(<CalendarSettings {...props} section="preferences" />);
    const field = view.byLabel('Default reminder') as HTMLSelectElement;
    expect(field.value).toBe('10');
    act(() => { field.value = choice; field.dispatchEvent(new Event('change', { bubbles: true })); });
    fire(view.all('button').find(item => item.textContent?.trim() === 'Save preferences') ?? null, 'click'); await settle();
    expect(savePreferences).toHaveBeenCalledWith(expect.objectContaining({ defaultReminderMinutes: saved }));
  });

  it('shows None when that was chosen before', () => {
    const view = render(<CalendarSettings {...props} preferences={{ ...preferences, defaultReminderMinutes: null }} section="preferences" />);
    expect((view.byLabel('Default reminder') as HTMLSelectElement).value).toBe('none');
  });
});

// Breaks: a value typed under one label is saved as another, or not at all.
it('saves every preference as it was typed', async () => {
  const view = render(<CalendarSettings {...props} section="preferences" />);
  typeInto(view.byLabel('Calendar time zone'), 'Asia/Kolkata');
  typeInto(view.byLabel('Working hours start'), '08:00'); typeInto(view.byLabel('Working hours end'), '16:00');
  toggle(view.byLabel('Work on Fri')); toggle(view.byLabel('Work on Sun'));
  const numbers = ['Meeting duration (minutes)', 'Buffer before suggested meeting (minutes)', 'Buffer after suggested meeting (minutes)', 'Minimum notice (minutes)', 'Time slot interval (minutes)'];
  numbers.forEach((label, index) => typeInto(view.byLabel(label), String(20 + index)));
  fire(view.all('button').find(item => item.textContent?.trim() === 'Save preferences') ?? null, 'click'); await settle();
  expect(savePreferences).toHaveBeenCalledExactlyOnceWith({ ...preferences, timeZone: 'Asia/Kolkata', workingDays: [1, 2, 3, 4, 0], workingStart: '08:00', workingEnd: '16:00', durationMinutes: 20, bufferBeforeMinutes: 21, bufferAfterMinutes: 22, minimumNoticeMinutes: 23, slotIntervalMinutes: 24 });
  expect(props.onSaved).toHaveBeenCalledOnce();
});

describe('importing a calendar file', () => {
  const importIcs = vi.fn<LocalCalendarAPI['importIcs']>();
  const load = async () => {
    Object.assign(window, { electronAPI: { calendar: { importIcs } } });
    const view = render(<CalendarSettings {...props} section="transfer" />);
    const again = async () => { typeInto(view.byLabel('Calendar import text'), 'BEGIN:VCALENDAR'); fire(view.all('button').find(item => item.textContent === 'Import events')!, 'click'); await settle(); };
    await again();
    return { view, again };
  };
  // Breaks: part of a calendar is missing and the user is told only how many events came in.
  it('lists what was left out by title, date and reason, until the next import', async () => {
    importIcs.mockResolvedValueOnce({ success: true, data: { imported: 1, skipped: [{ title: 'Birthday', date: '2026-03-12', reason: 'It repeats every year.' }] } });
    const { view, again } = await load();
    const list = view.byLabel('Events that were not imported')!;
    expect(view.find('[role="status"]')?.textContent).toBe('1 event imported.');
    expect(list.textContent).toMatch(/^1 entry was not imported:Birthday · .*2026It repeats every year\.$/);
    importIcs.mockResolvedValueOnce({ success: true, data: { imported: 2, skipped: [{ title: 'A', reason: 'x' }, { title: 'B', reason: 'y' }] } }); await again();
    expect(view.byLabel('Events that were not imported')!.textContent).toBe('2 entries were not imported:AxBy');
    importIcs.mockResolvedValueOnce({ success: false, error: 'Not a calendar.' }); await again();
    expect(view.byLabel('Events that were not imported')).toBeNull();
    expect(view.find('[role="alert"]')?.textContent).toBe('Not a calendar.');
  });
});

// Breaks: a chosen file is imported into another calendar, or one that cannot be read or is too large does nothing.
it('takes the text of the chosen file into the chosen calendar', async () => {
  const importIcs = vi.fn<LocalCalendarAPI['importIcs']>(async () => ({ success: true, data: { imported: 1, skipped: [] } }));
  Object.assign(window, { electronAPI: { calendar: { importIcs } } });
  const view = render(<CalendarSettings {...props} calendars={[calendar, { ...calendar, id: 'work', name: 'Work', isDefault: false }]} section="transfer" />);
  const choose = async (file: object) => { const field = view.byLabel('Import calendar file')!; Object.defineProperty(field, 'files', { configurable: true, value: [file] }); act(() => { field.dispatchEvent(new Event('change', { bubbles: true })); }); await settle(); };
  await choose({ size: 9_000_000, text: async () => 'big' }); expect(view.find('[role="alert"]')?.textContent).toContain('smaller than 1 MB');
  await choose({ size: 10, text: async () => { throw new Error('gone'); } }); expect(view.find('[role="alert"]')?.textContent).toBe('Could not read the selected file.');
  await choose({ size: 10, text: async () => 'BEGIN:VCALENDAR' }); expect(view.find('[role="alert"]')).toBeNull();
  const into = view.byLabel('Transfer calendar') as HTMLSelectElement; expect(into.value).toBe('personal');
  act(() => { into.value = 'work'; into.dispatchEvent(new Event('change', { bubbles: true })); });
  fire(view.all('button').find(item => item.textContent === 'Import events')!, 'click'); await settle();
  expect(importIcs).toHaveBeenCalledExactlyOnceWith({ calendarId: 'work', text: 'BEGIN:VCALENDAR' });
});

describe('exporting a calendar', () => {
  // Breaks: the user believes an exported file is a full copy, or fears to share it because of the notes in it.
  it('says that private notes are not in the file', () => {
    const view = render(<CalendarSettings {...props} section="transfer" />);
    expect(view.container.textContent).toContain('An export leaves out your private notes, so you can share the file.');
  });
});

describe('reminder wording', () => {
  // Breaks: "1440 min before", or an imported reminder missing from the list and shown as another one.
  it('names each reminder and adds an unusual one to the list', () => {
    expect([null, 0, 10, 60, 120, 1440, 2880, 90].map(reminderLabel)).toEqual(['None', 'At start', '10 min before', '1 hour before', '2 hours before', '1 day before', '2 days before', '90 min before']);
    expect(reminderChoices(45)).toEqual([0, 5, 10, 15, 30, 45, 60, 1440]);
    expect(reminderChoices(null)).toEqual(reminderChoices(10));
  });
});
