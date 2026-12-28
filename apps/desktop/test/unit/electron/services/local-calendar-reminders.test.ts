import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  interface Reminder {
    id: string;
    eventId: string;
    occurrenceId: string;
    title: string;
    startMs: number;
    timeZone: string;
    allDay?: boolean;
    invited?: boolean;
    late?: boolean;
  }
  interface Options { title: string; body: string; silent: boolean }
  const state = {
    dev: false,
    supported: true,
    userZone: 'UTC',
    nativeFailure: '' as '' | 'constructor' | 'show',
    reminders: [] as Reminder[],
    delivered: new Set<string>(),
    window: null as ReturnType<typeof makeWindow> | null,
  };
  function makeWindow() {
    return {
      show: vi.fn(),
      focus: vi.fn(),
      isDestroyed: vi.fn(() => false),
      webContents: {
        send: vi.fn(),
        isLoadingMainFrame: vi.fn(() => false),
        on: vi.fn(),
      },
    };
  }
  const notices: FakeNotification[] = [];
  class FakeNotification {
    readonly callbacks = new Map<string, () => void>();
    readonly show = vi.fn(() => {
      if (state.nativeFailure === 'show') throw new Error('Native delivery unavailable');
    });
    constructor(readonly options: Options) {
      if (state.nativeFailure === 'constructor') throw new Error('Native notifications unavailable');
      notices.push(this);
    }
    static isSupported = vi.fn(() => state.supported);
    on(event: string, callback: () => void): this { this.callbacks.set(event, callback); return this; }
  }
  const service = {
    dueReminders: vi.fn(() => state.reminders.filter(reminder => !state.delivered.has(reminder.id))),
    getPreferences: vi.fn(() => ({ timeZone: state.userZone })),
    markReminderDelivered: vi.fn((id: string) => { state.delivered.add(id); }),
    markRemindersChecked: vi.fn(),
  };
  const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), isLevelEnabled: vi.fn(() => false) };
  const getEventBus = vi.fn(() => { throw new Error('Calendar reminders must not subscribe to or mutate mail'); });
  return { state, makeWindow, notices, FakeNotification, service, logger, getEventBus };
});

vi.mock('electron', () => ({ Notification: h.FakeNotification }));
vi.mock('@sarvinbox/core', async () => ({
  // The real log helpers (errorDiagnostic): the warning below is built with them.
  ...(await import('../../../helpers/core-log-helpers')),
  createLogger: () => h.logger, getEventBus: h.getEventBus,
}));
vi.mock('../../../../electron/shared', () => ({ getMainWindow: () => h.state.window }));
vi.mock('../../../../electron/utils/dev-mode', () => ({ isDevBuild: () => h.state.dev, isReleaseBundle: () => !h.state.dev }));
vi.mock('../../../../electron/services/local-calendar-service', () => ({ getLocalCalendarService: () => h.service }));

import { noteInAppListening } from '../../../../electron/services/in-app-notices';
import { checkLocalCalendarReminders, startLocalCalendarReminders, startsIn, stopLocalCalendarReminders } from '../../../../electron/services/local-calendar-reminders';
import { setNotificationConfig } from '../../../../electron/services/notification-service';
import { clock } from '../../../helpers/clock';

const NOW = Date.parse('2026-10-21T12:00:00Z');
/** A window whose page shows in-app notices, as it says itself once it runs. */
const openWindow = () => { const window = h.makeWindow(); noteInAppListening(window.webContents as never, true); return window; };
const reminder = () => ({
  id: 'series:original:30:relocated', eventId: 'series-1', occurrenceId: 'series-1:1792589400000',
  title: 'Moved recurring meeting', startMs: NOW + 30 * 60_000, timeZone: 'UTC',
});
const target = () => ({ eventId: reminder().eventId, startMs: reminder().startMs, occurrenceId: reminder().occurrenceId });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  h.state.dev = false;
  h.state.supported = true;
  h.state.nativeFailure = '';
  h.state.userZone = 'UTC';
  h.state.reminders = [reminder()];
  h.state.delivered.clear();
  h.state.window = openWindow();
  h.notices.length = 0;
  setNotificationConfig({ mode: 'important', sound: true, workingHours: { enabled: false, days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' } });
});

afterEach(() => {
  stopLocalCalendarReminders();
  expect(h.getEventBus).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const ownTime = (ms: number, timeZone: string) => new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone }).format(ms);

describe('what a reminder says', () => {
  // Breaks: a 10:30 Vilnius meeting reminds a user in India with "10:30 EEST", three hours early or late in their head.
  it('gives the time on the user\'s clock, and the organizer\'s when it differs', () => {
    h.state.userZone = 'Asia/Kolkata';
    const startMs = Date.parse('2026-10-21T07:30Z');
    h.state.reminders = [{ ...reminder(), startMs, timeZone: 'Europe/Vilnius', invited: true }];
    checkLocalCalendarReminders();
    expect(h.notices[0].options.body).toBe(`${ownTime(startMs, 'Asia/Kolkata')} · Organizer time: ${clock('10:30')} Europe/Vilnius`);
    expect(ownTime(startMs, 'Asia/Kolkata')).toMatch(/1:00/);
  });

  // Breaks: the notice of most meetings ends in a cut-off "Organizer time: We…" that names UTC (audit CAL-D17).
  it('leaves UTC out', () => {
    h.state.userZone = 'Asia/Kolkata';
    h.state.reminders = [{ ...reminder(), startMs: Date.parse('2026-10-21T07:30Z'), timeZone: 'UTC', invited: true }];
    checkLocalCalendarReminders();
    expect(h.notices[0].options.body).toBe(ownTime(Date.parse('2026-10-21T07:30Z'), 'Asia/Kolkata'));
  });

  // Breaks: the user's own event in another zone is said to have an organizer.
  it('calls it the event time for the user\'s own event', () => {
    h.state.reminders = [{ ...reminder(), timeZone: 'Asia/Tokyo' }];
    checkLocalCalendarReminders();
    expect(h.notices[0].options.body).toContain(`Event time: ${clock('21:30')} Asia/Tokyo`);
  });

  // Breaks: a whole day reads as "Tue 18:30", the instant its date begins in another zone.
  it('names the date of a whole-day event, not a time', () => {
    h.state.userZone = 'Europe/Vilnius';
    h.state.reminders = [{ ...reminder(), startMs: Date.parse('2026-10-20T18:30Z'), timeZone: 'Asia/Kolkata', allDay: true }];
    checkLocalCalendarReminders();
    expect(h.notices[0].options.body).toMatch(/21.*all day|all day/);
    expect(h.notices[0].options.body).toContain('21');
    expect(h.notices[0].options.body).not.toMatch(/\d:\d\d/);
  });
});

describe('a reminder that was missed', () => {
  // Breaks: after a night with the lid closed the flight's reminder says "Thu 09:00" and not that it leaves in three hours.
  it('says how long it still is', () => {
    h.state.reminders = [{ ...reminder(), startMs: NOW + 3 * 3_600_000, late: true }];
    checkLocalCalendarReminders();
    expect(h.notices[0].options.body).toBe(`Starts in 3 hours · ${ownTime(NOW + 3 * 3_600_000, 'UTC')}`);
  });
  it.each([[8, 'Starts in 8 minutes'], [1, 'Starts in 1 minute'], [0, 'Starts now'], [-5, 'Started 5 minutes ago'], [59, 'Starts in 59 minutes'], [60, 'Starts in 1 hour'], [23 * 60, 'Starts in 23 hours'], [26 * 60, 'Starts in 1 day'], [3 * 1440, 'Starts in 3 days']])('words %i minutes', (minutes, text) => {
    expect(startsIn(NOW + minutes * 60_000, NOW)).toBe(text);
  });

  // Breaks: opening the laptop on Monday covers the screen with a stack of notices.
  it('comes in one notice when there are many, about the next event, beside the ones that are on time', () => {
    const late = [1, 2, 3, 4].map(hour => ({ ...reminder(), id: `late-${hour}`, title: `Meeting ${hour}`, startMs: NOW + hour * 3_600_000, occurrenceId: `late-${hour}`, late: true }));
    h.state.reminders = [...late, reminder()];
    checkLocalCalendarReminders();
    expect(h.notices.map(notice => notice.options.title)).toEqual(['4 calendar reminders', reminder().title]);
    expect(h.notices[0].options.body).toContain('Meeting 1: Starts in 1 hour'); expect(h.notices[0].options.body).toContain('and 3 more');
    expect([...h.state.delivered]).toEqual(['late-1', 'late-2', 'late-3', 'late-4', reminder().id]);
    h.notices[0].callbacks.get('click')!();
    expect(h.state.window!.webContents.send).toHaveBeenCalledWith('calendar:openEvent', expect.objectContaining({ occurrenceId: 'late-1' }));
  });
  it('comes one by one when there are few', () => {
    h.state.reminders = [1, 2, 3].map(hour => ({ ...reminder(), id: `late-${hour}`, late: true }));
    checkLocalCalendarReminders();
    expect(h.notices).toHaveLength(3);
  });

  // Breaks: reminders that could not be shown (no window yet) are written off as seen, and never come.
  it('is not written off before everything was shown', () => {
    h.state.supported = false; h.state.window = null; checkLocalCalendarReminders();
    expect(h.service.markRemindersChecked).not.toHaveBeenCalled();
    h.state.window = openWindow(); checkLocalCalendarReminders();
    expect(h.service.markRemindersChecked).toHaveBeenCalledExactlyOnceWith(NOW);
    h.service.dueReminders.mockImplementationOnce(() => { throw new Error('locked'); }); checkLocalCalendarReminders();
    expect(h.service.markRemindersChecked).toHaveBeenCalledOnce();
  });
});

describe('local calendar reminder delivery', () => {
  it('delivers natively once, marks only after show, and never mirrors the same notice in-app', () => {
    h.service.markReminderDelivered.mockImplementationOnce((id: string) => {
      expect(h.notices[0].show).toHaveBeenCalledOnce();
      h.state.delivered.add(id);
    });
    checkLocalCalendarReminders();
    checkLocalCalendarReminders();

    expect(h.notices).toHaveLength(1);
    expect(h.notices[0].options).toMatchObject({ title: reminder().title, silent: false });
    // Changed deliberately (audit calendar-6): the text is in the user's own time
    // zone, so it no longer names the zone of the event.
    expect(h.notices[0].options.body).toBe(ownTime(NOW + 30 * 60_000, 'UTC'));
    expect(h.service.markReminderDelivered).toHaveBeenCalledExactlyOnceWith(reminder().id);
    expect(h.state.window!.webContents.send).not.toHaveBeenCalled();
  });

  it.each([
    ['sound disabled', false, { enabled: false, days: [], start: '00:00', end: '23:59' }],
    ['outside working days', true, { enabled: true, days: [(new Date(NOW).getDay() + 1) % 7], start: '00:00', end: '23:59' }],
  ])('uses the shared silent policy when %s', (_name, sound, workingHours) => {
    setNotificationConfig({ sound, workingHours });
    checkLocalCalendarReminders();
    expect(h.notices[0].options.silent).toBe(true);
    expect(h.service.markReminderDelivered).toHaveBeenCalledWith(reminder().id);
  });

  it('keeps an explicit reminder visible when mail notifications are off', () => {
    setNotificationConfig({ mode: 'off', sound: true });
    checkLocalCalendarReminders();
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0].options.silent).toBe(false);
    expect(h.service.markReminderDelivered).toHaveBeenCalledOnce();
  });

  it('opens the exact relocated recurring occurrence on native click', () => {
    checkLocalCalendarReminders();
    h.notices[0].callbacks.get('click')!();
    expect(h.state.window!.show).toHaveBeenCalledOnce();
    expect(h.state.window!.focus).toHaveBeenCalledOnce();
    expect(h.state.window!.webContents.send).toHaveBeenCalledExactlyOnceWith('calendar:openEvent', target());
  });

  it('tolerates a native click after the main window has closed', () => {
    checkLocalCalendarReminders();
    h.state.window = null;
    expect(() => h.notices[0].callbacks.get('click')!()).not.toThrow();
    expect(h.service.markReminderDelivered).toHaveBeenCalledOnce();
  });

  it.each(['dev', 'unsupported', 'constructor', 'show'] as const)('falls back once in-app when native delivery is %s', reason => {
    h.state.dev = reason === 'dev';
    h.state.supported = reason !== 'unsupported';
    h.state.nativeFailure = reason === 'constructor' || reason === 'show' ? reason : '';
    h.state.window!.webContents.send.mockImplementationOnce((channel, notice) => {
      expect(h.service.markReminderDelivered).not.toHaveBeenCalled();
      expect(channel).toBe('notifications:in-app');
      expect(notice).toMatchObject({ title: reminder().title, subtitle: 'Calendar reminder', calendarEvent: target() });
      expect(notice).not.toHaveProperty('emailId');
      expect(notice).not.toHaveProperty('accountId');
    });
    checkLocalCalendarReminders();
    checkLocalCalendarReminders();
    expect(h.state.window!.webContents.send).toHaveBeenCalledOnce();
    expect(h.service.markReminderDelivered).toHaveBeenCalledExactlyOnceWith(reminder().id);
    if (reason === 'dev' || reason === 'unsupported') expect(h.notices).toHaveLength(0);
  });

  it.each(['missing', 'destroyed', 'loading'] as const)('does not consume an in-app reminder while the window is %s', reason => {
    h.state.supported = false;
    const initialWindow = h.state.window!;
    if (reason === 'missing') h.state.window = null;
    if (reason === 'destroyed') initialWindow.isDestroyed.mockReturnValue(true);
    if (reason === 'loading') initialWindow.webContents.isLoadingMainFrame.mockReturnValue(true);
    checkLocalCalendarReminders();
    expect(initialWindow.webContents.send).not.toHaveBeenCalled();
    expect(h.service.markReminderDelivered).not.toHaveBeenCalled();

    h.state.window = openWindow();
    checkLocalCalendarReminders();
    expect(h.state.window.webContents.send).toHaveBeenCalledOnce();
    expect(h.service.markReminderDelivered).toHaveBeenCalledWith(reminder().id);
  });

  // Breaks (CAL-D16): a reminder missed while the app was closed is sent to a page that has not started, and never shown.
  it('keeps an in-app reminder until the page says that it listens', () => {
    h.state.supported = false;
    const window = h.makeWindow(); h.state.window = window;
    const reached = () => window.webContents.send.mock.calls.length;
    const tell = (event: string) => window.webContents.on.mock.calls.filter(([name]) => name === event).forEach(([, listener]) => (listener as () => void)());
    startLocalCalendarReminders();
    vi.advanceTimersByTime(60_000);
    expect(reached()).toBe(0); expect(h.service.markReminderDelivered).not.toHaveBeenCalled();
    noteInAppListening(window.webContents as never, true);
    vi.advanceTimersByTime(30_000);
    expect(reached()).toBe(1); expect(h.service.markReminderDelivered).toHaveBeenCalledExactlyOnceWith(reminder().id);
    // A page that was reloaded, crashed or stopped listening has to say so again.
    for (const stop of [() => tell('did-navigate'), () => tell('render-process-gone'), () => noteInAppListening(window.webContents as never, false)]) {
      noteInAppListening(window.webContents as never, true); stop();
      h.state.delivered.clear(); const before = reached();
      vi.advanceTimersByTime(60_000); expect(reached()).toBe(before);
      noteInAppListening(window.webContents as never, true);
      vi.advanceTimersByTime(30_000); expect(reached()).toBe(before + 1);
    }
    // Watched once, however often the page starts.
    expect(window.webContents.on).toHaveBeenCalledTimes(2);
  });

  it('does not mark a failed in-app send delivered and retries it next check', () => {
    h.state.supported = false;
    h.state.window!.webContents.send.mockImplementationOnce(() => { throw new Error('Renderer closed before delivery'); });
    expect(checkLocalCalendarReminders).not.toThrow();
    expect(h.service.markReminderDelivered).not.toHaveBeenCalled();
    // Changed deliberately (logging rules): this used to log the error's message,
    // which can quote an event's text; the line now says what kind of failure it was.
    expect(h.logger.warn).toHaveBeenCalledWith('Could not check local calendar reminders', { name: 'Error' });

    checkLocalCalendarReminders();
    expect(h.state.window!.webContents.send).toHaveBeenCalledTimes(2);
    expect(h.service.markReminderDelivered).toHaveBeenCalledExactlyOnceWith(reminder().id);
  });

  it('can deliver natively with no loaded renderer', () => {
    h.state.window!.webContents.isLoadingMainFrame.mockReturnValue(true);
    checkLocalCalendarReminders();
    expect(h.notices[0].show).toHaveBeenCalledOnce();
    expect(h.service.markReminderDelivered).toHaveBeenCalledWith(reminder().id);
    expect(h.state.window!.webContents.send).not.toHaveBeenCalled();
  });

  it('retains every undelivered receipt when the calendar cannot be read', () => {
    h.service.dueReminders.mockImplementationOnce(() => { throw Object.assign(new Error('Encrypted calendar is unavailable: SUMMARY:Sentinel review'), { code: 'SQLITE_NOTADB' }); });
    expect(checkLocalCalendarReminders).not.toThrow();
    expect(h.notices).toHaveLength(0);
    expect(h.service.markReminderDelivered).not.toHaveBeenCalled();
    // Changed deliberately (logging rules): this used to log the error's message.
    expect(h.logger.warn).toHaveBeenCalledWith('Could not check local calendar reminders', { name: 'Error', code: 'SQLITE_NOTADB' });
    expect(JSON.stringify(h.logger.warn.mock.calls)).not.toContain('Sentinel');
    checkLocalCalendarReminders();
    expect(h.notices).toHaveLength(1);
  });
});

describe('local calendar reminder timer', () => {
  it('starts immediately once, polls every 30 seconds, and stops idempotently', () => {
    h.state.reminders = [];
    startLocalCalendarReminders();
    startLocalCalendarReminders();
    expect(h.service.dueReminders).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(29_999);
    expect(h.service.dueReminders).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(h.service.dueReminders).toHaveBeenCalledTimes(2);
    stopLocalCalendarReminders();
    stopLocalCalendarReminders();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(h.service.dueReminders).toHaveBeenCalledTimes(2);
    startLocalCalendarReminders();
    expect(h.service.dueReminders).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('keeps polling after an initial unreadable calendar and records only subsequent delivery', () => {
    h.service.dueReminders.mockImplementationOnce(() => { throw new Error('Calendar temporarily locked'); });
    startLocalCalendarReminders();
    expect(h.service.markReminderDelivered).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(30_000);
    expect(h.notices).toHaveLength(1);
    expect(h.service.markReminderDelivered).toHaveBeenCalledExactlyOnceWith(reminder().id);
  });
});
