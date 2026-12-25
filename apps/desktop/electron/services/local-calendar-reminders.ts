import { randomUUID } from 'node:crypto';

import { createLogger, errorDiagnostic } from '@sarvinbox/core';
import { Notification } from 'electron';

import { formatDateTime } from '../../src/utils/clock';
import { timeInOtherZone } from '../../src/utils/local-calendar';
import { getMainWindow } from '../shared';
import { isDevBuild } from '../utils/dev-mode';

import { showsInAppNotices } from './in-app-notices';
import { getLocalCalendarService, type LocalCalendarReminder } from './local-calendar-service';
import { notificationShouldBeSilent } from './notification-service';

const logger = createLogger('calendar-reminders');
let timer: ReturnType<typeof setInterval> | undefined;

/** More missed reminders than this come as one notice, not as a stack of them. */
const MAX_SINGLE_MISSED = 3;

/** "Starts in 3 hours", "Started 5 minutes ago". */
export function startsIn(startMs: number, now: number): string {
  const minutes = Math.round((startMs - now) / 60_000);
  if (minutes === 0) return 'Starts now';
  const hours = Math.round(minutes / 60);
  const [value, unit] = Math.abs(minutes) < 60 ? [minutes, 'minute'] as const : Math.abs(hours) < 24 ? [hours, 'hour'] as const : [Math.round(hours / 24), 'day'] as const;
  return `${minutes > 0 ? 'Starts' : 'Started'} ${new Intl.RelativeTimeFormat('en').format(value, unit)}`;
}

/** When the event is, in the user's own time zone; the event's own clock follows when it reads differently. A late reminder says first how long it still is. */
export function reminderText(reminder: LocalCalendarReminder, timeZone: string, now = Date.now()): string {
  if (reminder.allDay) return `${formatDateTime(reminder.startMs, { weekday: 'short', day: 'numeric', month: 'short', timeZone: reminder.timeZone })}, all day`;
  const own = formatDateTime(reminder.startMs, { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone });
  const other = timeInOtherZone(reminder.startMs, reminder.timeZone, timeZone);
  return `${reminder.late ? `${startsIn(reminder.startMs, now)} · ` : ''}${own}${other ? ` · ${reminder.invited ? 'Organizer time' : 'Event time'}: ${other}` : ''}`;
}

/** Shows one notice, on the system or in the window. False when there was nowhere to show it: it is tried again. */
function notify(title: string, body: string, first: LocalCalendarReminder): boolean {
  const target = { eventId: first.eventId, startMs: first.startMs, occurrenceId: first.occurrenceId };
  if (!isDevBuild() && Notification.isSupported()) {
    try {
      const notification = new Notification({ title, body, silent: notificationShouldBeSilent() });
      notification.on('click', () => {
        const window = getMainWindow();
        window?.show();
        window?.focus();
        window?.webContents.send('calendar:openEvent', target);
      });
      notification.show();
      return true;
    } catch { /* Use the existing in-app notification surface below. */ }
  }
  const window = getMainWindow();
  if (!showsInAppNotices(window)) return false;
  window.webContents.send('notifications:in-app', { id: `calendar-${randomUUID()}`, title, body, subtitle: 'Calendar reminder', calendarEvent: target });
  return true;
}

export function checkLocalCalendarReminders(): void {
  try {
    const service = getLocalCalendarService();
    const now = Date.now();
    const reminders = service.dueReminders(now);
    const missed = reminders.filter(reminder => reminder.late);
    // After a long sleep: one notice for all of them, about the next event first.
    const grouped = missed.length > MAX_SINGLE_MISSED ? missed : [];
    let allShown = true;
    if (reminders.length) {
      const { timeZone } = service.getPreferences();
      const notices = [...(grouped.length ? [grouped] : []), ...reminders.filter(reminder => !grouped.includes(reminder)).map(reminder => [reminder])];
      for (const [first, ...others] of notices as Array<[LocalCalendarReminder, ...LocalCalendarReminder[]]>) {
        const shown = others.length ? notify(`${others.length + 1} calendar reminders`, `${first.title}: ${reminderText(first, timeZone, now)}, and ${others.length} more`, first)
          : notify(first.title, reminderText(first, timeZone, now), first);
        if (shown) for (const reminder of [first, ...others]) service.markReminderDelivered(reminder.id);
        else allShown = false;
      }
    }
    if (allShown) service.markRemindersChecked(now);
  } catch (error) {
    // An unreadable calendar is a failure, never an empty calendar.
    logger.warn('Could not check local calendar reminders', errorDiagnostic(error));
  }
}

/** Reminders run while Sarv Inbox is open; delivered occurrences survive restarts. */
export function startLocalCalendarReminders(): void {
  if (timer) return;
  checkLocalCalendarReminders();
  timer = setInterval(checkLocalCalendarReminders, 30_000);
  timer.unref?.();
}

export function stopLocalCalendarReminders(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
