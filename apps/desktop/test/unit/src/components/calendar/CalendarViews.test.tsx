// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CalendarViews, type CalendarViewsProps } from '../../../../../src/components/calendar/CalendarViews';
import type { LocalCalendar, LocalCalendarOccurrence } from '../../../../../src/types/local-calendar';
import { clock, onClock } from '../../../../helpers/clock';
import { act, cleanup, fire, render } from '../../../../helpers/render';

const work: LocalCalendar = { id: 'work', name: 'Work', color: '#2563eb', visible: true, blocksAvailability: true, isDefault: true, provider: 'local' };
const NOW = Date.parse('2026-10-21T10:20Z');
function occurrence(id: string, hour = 10, duration = 60, extra = {}): LocalCalendarOccurrence {
  const startMs = Date.parse('2026-10-21T00:00Z') + hour * 3_600_000;
  const endMs = startMs + duration * 60_000;
  return { occurrenceId: `${id}:${startMs}`, eventId: id, startMs, endMs, event: { id, calendarId: 'work', title: id, description: '', location: '', startMs, endMs, allDay: false, timeZone: 'UTC', busy: true, status: 'confirmed', reminderMinutes: null, updatedAt: NOW, ...extra } };
}
/** What the pointer shows on an event. The tooltip is the shared one, not the slow native title. */
function hover(button: HTMLElement): string {
  vi.useFakeTimers();
  try {
    fire(button, 'mouseover'); act(() => { vi.advanceTimersByTime(500); });
    const text = document.querySelector('.calendar-canvas-tooltip')?.textContent ?? '';
    fire(button, 'mouseout'); return text;
  } finally { vi.useRealTimers(); }
}
/** Where a timed event stands in its day. */
const place = (button: HTMLElement | null) => button!.closest<HTMLElement>('.calendar-canvas-timed-place')!.style;
function mount(overrides: Partial<CalendarViewsProps> = {}) {
  const props: CalendarViewsProps = { view: 'month', date: '2026-10-21', timeZone: 'UTC', calendars: [work], occurrences: [occurrence('Planning')], onOpen: vi.fn(), onCreate: vi.fn(), onDateSelect: vi.fn(), nowMs: NOW, ...overrides };
  return { ...render(<CalendarViews {...props} />), props };
}
afterEach(cleanup);

describe('a meeting whose organizer sent a change we could not apply', () => {
  const source = { accountId: 'a', emailId: 'm', organizer: 'organizer@example.com', response: 'accepted' as const };
  const weekly = { recurrence: { frequency: 'weekly' as const, interval: 1 } };
  const later = { ...occurrence('Review', 34, 60, weekly), eventId: 'Review' };
  // Breaks: the old time looks as certain as any other, in every view.
  it.each(['month', 'day', 'week', 'agenda'] as const)('is marked in the %s view', view => {
    const items = [occurrence('Review', 10, 60, weekly), later, occurrence('Other', 12), occurrence('Holiday', 0, 1440, { allDay: true })];
    const mounted = mount({ view, occurrences: items, sources: { Review: { ...source, unreadChange: { emailId: 'x', single: true } }, Holiday: { ...source, unreadChange: { emailId: 'y', single: false } } } });
    const marked = mounted.all('button[aria-label^="Open event"]').filter(button => button.querySelector('svg.calendar-canvas-changed, .calendar-canvas-changed svg'));
    expect(new Set(marked.map(button => button.getAttribute('aria-label')))).toEqual(new Set([
      'Open event: Review (Work). The organizer changed one meeting of this series. Check the email for the right time.',
      'Open event: Holiday (Work). The organizer changed this meeting. Check the email for the details.']));
    for (const button of marked) expect(view === 'agenda' ? button.title : hover(button)).toMatch(/organizer changed/);
  });
  // Breaks: every meeting of the series is marked although only one is in doubt.
  it('marks only that one when it is known, and none that is cancelled', () => {
    const items = [occurrence('Review', 10, 60, weekly), later, occurrence('Gone', 14, 60, { status: 'cancelled' })];
    const change = { emailId: 'x', single: true, startMs: later.startMs };
    const view = mount({ occurrences: items, sources: { Review: { ...source, unreadChange: change }, Gone: { ...source, unreadChange: { emailId: 'y', single: false } } } });
    expect(view.all('.calendar-canvas-changed').map(icon => icon.closest('section')!.getAttribute('aria-label'))).toEqual([expect.stringContaining('October 22')]);
  });
});

describe('how a meeting stands', () => {
  const from = { accountId: 'a', emailId: 'm', organizer: 'organizer@example.com' };
  const listed = (view: 'agenda' | 'month', status: 'cancelled' | 'tentative' | 'confirmed', source?: Record<string, unknown>) => {
    const items = Array.from({ length: 5 }, (_, index) => occurrence(`Call ${index}`, 10 + index, 60, { status, busy: false }));
    const mounted = mount({ view, occurrences: items, sources: source ? Object.fromEntries(items.map(item => [item.eventId, { ...from, ...source }])) as CalendarViewsProps['sources'] : {} });
    if (view === 'month') fire(mounted.find('.calendar-canvas-more'), 'click');
    const text = mounted.find('.calendar-canvas-list-details small')!.textContent;
    cleanup();
    return text;
  };

  // Breaks (LT-122): a meeting that takes place reads as cancelled because the user declined it,
  // and one they never answered reads as if they had said maybe.
  it.each(['agenda', 'month'] as const)('is the word of the user, not the one it is stored under (%s)', view => {
    expect(listed(view, 'cancelled', { response: 'declined' })).toBe('Work · Free · declined');
    expect(listed(view, 'cancelled', { response: 'declined', cancelled: true })).toBe('Work · Free · cancelled');
    expect(listed(view, 'cancelled')).toBe('Work · Free · cancelled');
    expect(listed(view, 'tentative', { response: 'needs-action' })).toBe('Work · Free · not answered');
    expect(listed(view, 'tentative', { response: 'accepted' })).toBe('Work · Free · not answered');
    expect(listed(view, 'tentative', { response: 'tentative' })).toBe('Work · Free · tentative');
    expect(listed(view, 'tentative')).toBe('Work · Free · tentative');
    expect(listed(view, 'confirmed', { response: 'accepted' })).toBe('Work · Free');
  });
});

describe('conventional Calendar canvas', () => {
  it('renders a dynamic month with separate weekday header, date navigation and distinct today marker', () => {
    const view = mount();
    expect(view.all('.calendar-canvas-weekdays span')).toHaveLength(7);
    expect(view.all('.calendar-canvas-month-day')).toHaveLength(35);
    expect(view.byLabel('Show day 2026-10-21')?.getAttribute('aria-current')).toBe('date');
    fire(view.byLabel('Show day 2026-10-22'), 'click'); expect(view.props.onDateSelect).toHaveBeenCalledExactlyOnceWith('2026-10-22');
    fire(view.byLabel('Create event on 2026-10-22'), 'click'); expect(view.props.onCreate).toHaveBeenCalledExactlyOnceWith('2026-10-22');
  });

  it('keeps month rows finite and opens every hidden event in a focus-trapped list', () => {
    const items = Array.from({ length: 7 }, (_, index) => occurrence(`Meeting ${index + 1}`, 8 + index));
    const view = mount({ occurrences: items });
    expect(view.all('.calendar-canvas-event-strip')).toHaveLength(3);
    const more = view.byLabel('Show all 7 events on 2026-10-21')!;
    expect(more.textContent).toBe('+4 more'); more.focus(); fire(more, 'click');
    const dialog = view.byLabel('Events on 2026-10-21')!;
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.querySelectorAll('.calendar-canvas-list-event')).toHaveLength(7);
    expect(document.activeElement).toBe(view.byLabel('Close day events'));
    const controls = [...dialog.querySelectorAll('button')]; controls.at(-1)!.focus(); fire(controls.at(-1)!, 'keydown', { key: 'Tab' });
    expect(document.activeElement).toBe(controls[0]);
    fire(dialog.querySelector('[aria-label="Open event: Meeting 7 (Work)"]'), 'click');
    expect(view.props.onOpen).toHaveBeenCalledExactlyOnceWith(items[6]); expect(view.byLabel('Events on 2026-10-21')).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it('dismisses month overflow with Escape and clears it when the displayed month changes', () => {
    const view = mount({ occurrences: Array.from({ length: 5 }, (_, i) => occurrence(`Meeting ${i}`)) });
    fire(view.byLabel('Show all 5 events on 2026-10-21'), 'click'); fire(view.byLabel('Events on 2026-10-21'), 'keydown', { key: 'Escape' });
    expect(view.byLabel('Events on 2026-10-21')).toBeNull();
    fire(view.byLabel('Show all 5 events on 2026-10-21'), 'click'); view.rerender(<CalendarViews {...view.props} date="2026-11-21" />);
    expect(view.byLabel('Events on 2026-10-21')).toBeNull();
  });

  it('positions week meetings in overlap lanes, retains all-day events and creates at the selected half hour', () => {
    const first = occurrence('Planning', 10, 60);
    const second = occurrence('Review', 10.5, 60);
    const holiday = occurrence('Holiday', 0, 1440, { allDay: true });
    const view = mount({ view: 'week', occurrences: [first, second, holiday] });
    expect(view.all('.calendar-canvas-time-day')).toHaveLength(7);
    expect(view.find('.calendar-canvas-time-scroll')?.scrollTop).toBe(560); // an hour before 10:20, the current time
    const planning = view.byLabel('Open event: Planning (Work)')!;
    expect(place(planning).top).toBe('600px'); expect(place(planning).height).toBe('60px'); expect(place(planning).width).toContain('50%');
    expect(place(view.byLabel('Open event: Review (Work)')).left).toContain('50%');
    expect(view.byLabel('Open event: Holiday (Work)')?.closest('.calendar-canvas-all-day')).not.toBeNull();
    expect(view.byLabel('Current time')?.style.top).toBe('620px');
    fire(view.byLabel(`Create event on 2026-10-21 at ${clock('14:30')}`), 'click'); expect(view.props.onCreate).toHaveBeenCalledExactlyOnceWith('2026-10-21', 870);
    fire(planning, 'click'); expect(view.props.onOpen).toHaveBeenCalledExactlyOnceWith(first);
  });

  it('shows timed multi-day segments on each date and keeps very late short events readable inside the day', () => {
    const overnight = occurrence('Overnight', 23, 120);
    const late = occurrence('Last minute', 23 + 59 / 60, 1);
    const view = mount({ view: 'week', occurrences: [overnight, late] });
    const segments = view.all('[aria-label="Open event: Overnight (Work)"]'); expect(segments).toHaveLength(2);
    expect(segments[0]!.textContent).toContain('→'); expect(segments[1]!.textContent).toContain('←');
    const last = view.byLabel('Open event: Last minute (Work)')!;
    expect(place(last).height).toBe('28px'); expect(Number.parseFloat(place(last).top) + Number.parseFloat(place(last).height)).toBe(1440);
  });

  it('uses day-aware overnight times in month, agenda and the expanded day list without changing the event locator', () => {
    const night = occurrence('Overnight', 22, 210);
    const end = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(night.endMs);
    const view = mount({ occurrences: [night] });
    const monthEvents = view.all('[aria-label="Open event: Overnight (Work)"]');
    expect(monthEvents).toHaveLength(2);
    expect(monthEvents[1]!.querySelector('.calendar-canvas-event-time')?.textContent).toBe(`Until ${end}`);
    expect(hover(monthEvents[1]!)).toMatch(/21.*22/);
    view.rerender(<CalendarViews {...view.props} view="agenda" />);
    const agendaEvents = view.all('[aria-label="Open event: Overnight (Work)"]');
    expect(agendaEvents[0]!.querySelector('.calendar-canvas-list-time')?.textContent).toContain(clock('00:00'));
    expect(agendaEvents[1]!.querySelector('.calendar-canvas-list-time')?.textContent).toBe(`${clock('00:00')}${end}`);
    expect(agendaEvents[1]!.textContent).toContain('Continues from previous day');
    const moreItems = [night, ...Array.from({ length: 4 }, (_, i) => {
      const item = occurrence(`Next day ${i}`, 9 + i);
      return { ...item, startMs: item.startMs + 86_400_000, endMs: item.endMs + 86_400_000 };
    })];
    view.rerender(<CalendarViews {...view.props} occurrences={moreItems} />);
    fire(view.byLabel('Show all 5 events on 2026-10-22'), 'click');
    const expanded = view.byLabel('Events on 2026-10-22')!.querySelector('[aria-label="Open event: Overnight (Work)"]')!;
    expect(expanded.querySelector('.calendar-canvas-list-time')?.textContent).toBe(`${clock('00:00')}${end}`);
    fire(expanded, 'click'); expect(view.props.onOpen).toHaveBeenCalledExactlyOnceWith(night);
  });

  it('offers one keyboard slot per day with arrow navigation and preserves explicit all-day creation', () => {
    const view = mount({ view: 'week', occurrences: [] });
    expect(view.all('.calendar-canvas-slot[tabindex="0"]')).toHaveLength(7);
    const escaped = vi.fn(); window.addEventListener('keydown', escaped);
    try {
      const first = view.byLabel(`Create event on 2026-10-21 at ${clock('09:00')}`)!;
      act(() => first.focus()); fire(first, 'keydown', { key: 'ArrowDown' });
      const half = view.byLabel(`Create event on 2026-10-21 at ${clock('09:30')}`)!;
      expect(document.activeElement).toBe(half); expect(first.tabIndex).toBe(-1); expect(half.tabIndex).toBe(0);
      fire(half, 'keydown', { key: 'ArrowRight' }); expect(document.activeElement).toBe(view.byLabel(`Create event on 2026-10-22 at ${clock('09:30')}`));
      expect(escaped).not.toHaveBeenCalled(); expect(view.all('.calendar-canvas-slot[tabindex="0"]')).toHaveLength(7);
      fire(view.byLabel('Create event on 2026-10-21'), 'click'); expect(view.props.onCreate).toHaveBeenCalledExactlyOnceWith('2026-10-21', undefined, true);
    } finally { window.removeEventListener('keydown', escaped); }
  });

  it('filters hidden calendars and renders the selected display timezone without moving all-day dates', () => {
    const hidden = { ...work, id: 'hidden', name: 'Hidden', visible: false };
    const holiday = occurrence('Holiday', 0, 1440, { allDay: true });
    const view = mount({ view: 'day', timeZone: 'Asia/Kolkata', calendars: [work, hidden], occurrences: [occurrence('Planning'), holiday, occurrence('Hidden event', 10, 60, { calendarId: 'hidden' })] });
    expect(place(view.byLabel('Open event: Planning (Work)')).top).toBe('930px');
    expect(view.byLabel('Open event: Holiday (Work)')).not.toBeNull();
    expect(view.byLabel('Open event: Hidden event (Hidden)')).toBeNull();
    expect(view.byLabel('Current time')?.style.top).toBe('950px');
  });

  const long = 'Quarterly planning with the support and the billing teams';
  // Breaks: a title is cut to eight letters and there is no way to read the rest without opening the event (live note 23).
  it.each(['month', 'week', 'day'] as const)('shows the full title, time and place on hover in the %s view', view => {
    const items = [occurrence(long, 10, 60, { location: 'Room 4, second floor' }), occurrence('Holiday', 0, 1440, { allDay: true, location: 'Everywhere' })];
    const mounted = mount({ view, occurrences: items });
    const text = hover(mounted.byLabel(`Open event: ${long} (Work)`)!);
    expect(text).toContain(long); expect(text).toContain('Room 4, second floor'); expect(text).toMatch(/21.*10:00/);
    expect(hover(mounted.byLabel('Open event: Holiday (Work)')!)).toContain('Everywhere');
    expect(document.querySelector('.calendar-canvas-tooltip')).toBeNull();
    expect(mounted.all('button[title]')).toEqual([]);
  });

  // Breaks: one line per event although the cell is empty below it, or a full cell grows and hides events.
  it('gives the free lines of a month cell to its titles', () => {
    const lines = (count: number) => {
      const view = mount({ occurrences: Array.from({ length: count }, (_, i) => occurrence(`${long} ${i}`, 8 + i)) });
      const result = view.all('.calendar-canvas-event-strip').map(strip => `${strip.style.getPropertyValue('--event-lines')}${strip.classList.contains('is-wrapped') ? ' wrapped' : ''}`);
      view.unmount(); return result;
    };
    expect(lines(1)).toEqual(['3 wrapped']); expect(lines(2)).toEqual(['2 wrapped', '1']);
    expect(lines(3)).toEqual(['1', '1', '1']); expect(lines(5)).toEqual(['1', '1', '1']);
  });

  describe('the times of a day', () => {
    let restore = () => {};
    afterEach(() => { restore(); });

    // Breaks: the hours read 20:30 beside a card and a reminder that say 8:30 PM (audit CAL-D23).
    it.each([['h12', '1:00 PM', '1:00 – 2:00 PM', /12:00 AM$/], ['h23', '13:00', '13:00 – 14:00', /00:00$/]] as const)('are written on the clock of the computer (%s), in every view', (hourCycle, hour, range, midnight) => {
      restore = onClock({ hourCycle, language: 'en-GB' });
      const items = [occurrence('Planning', 13, 60), occurrence('Overnight', 22, 210)];
      const view = mount({ view: 'day', occurrences: items });
      const text = (selector: string) => view.all(selector).map(item => (item.textContent ?? '').replace(/\u2009/g, ' '));
      expect(text('.calendar-canvas-hours span')[13]).toBe(hour);
      expect(text('.calendar-canvas-hours span')[0]).toMatch(midnight);
      expect(text('.calendar-canvas-timed-event')[0]).toContain(range);
      expect(text('.calendar-canvas-timed-event')[1]).toMatch(midnight);
      expect(view.all('.calendar-canvas-slot')[26]!.dataset.hint!).toBe(`+ New event ${hour}`);
      view.rerender(<CalendarViews {...view.props} view="agenda" />);
      expect(text('.calendar-canvas-list-time')[1]).toMatch(midnight);
    });
  });

  describe('where a day or a week opens', () => {
    const top = (overrides: Partial<CalendarViewsProps>) => { const view = mount({ view: 'day', ...overrides }); const value = view.find('.calendar-canvas-time-scroll')!.scrollTop; view.unmount(); return value; };

    // Breaks: at two in the night the current time, and before eight every event, is above the visible part (audit CAL-D23).
    it('shows the current time today, and the first event on other days', () => {
      const early = [occurrence('Flight', 5), occurrence('Planning', 10)];
      expect(top({ occurrences: early, nowMs: Date.parse('2026-10-21T02:06Z') })).toBe(66);
      expect(top({ occurrences: early, nowMs: Date.parse('2026-10-21T00:20Z') })).toBe(0);
      expect(top({ view: 'week', occurrences: early, nowMs: Date.parse('2026-10-23T15:00Z') })).toBe(840);
      const later = Date.parse('2026-11-05T15:00Z');
      expect(top({ occurrences: early, nowMs: later })).toBe(240);
      expect(top({ view: 'week', occurrences: early, nowMs: later })).toBe(240);
      expect(top({ occurrences: [occurrence('Dinner', 19)], nowMs: later })).toBe(1080);
      expect(top({ occurrences: [], nowMs: later })).toBe(480);
      // What began the day before, and whole days, are no reason to open at midnight.
      const before = occurrence('Night train', -3, 600);
      expect(top({ occurrences: [before, occurrence('Holiday', 0, 1440, { allDay: true })], nowMs: later })).toBe(480);
    });

    // Breaks: the grid jumps back under the user each minute, or when an event is added.
    it('stays where the user scrolled until the days change', () => {
      const view = mount({ view: 'day' }); const grid = view.find('.calendar-canvas-time-scroll')!;
      grid.scrollTop = 100;
      view.rerender(<CalendarViews {...view.props} view="day" nowMs={NOW + 60_000} occurrences={[occurrence('New', 3)]} />);
      expect(grid.scrollTop).toBe(100);
      view.rerender(<CalendarViews {...view.props} view="day" date="2026-10-22" occurrences={[occurrence('New', 33)]} />);
      expect(grid.scrollTop).toBe(480);
    });
  });

  // Breaks: one half hour is grey "for no visible reason" (live note 104): it is the one under the pointer, and it says so.
  it('names what a highlighted half hour is for', () => {
    const view = mount({ view: 'day', occurrences: [], timeZone: 'Asia/Calcutta' });
    expect(view.byLabel(`Create event on 2026-10-21 at ${clock('08:30')}`)!.dataset.hint).toBe(`+ New event ${clock('08:30')}`);
    vi.useFakeTimers();
    try {
      fire(view.find('.calendar-canvas-time-corner'), 'mouseover'); act(() => { vi.advanceTimersByTime(500); });
      expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('Asia/Kolkata');
    } finally { vi.useRealTimers(); }
  });
});
