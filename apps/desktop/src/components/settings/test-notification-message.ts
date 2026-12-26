/**
 * The line shown under Settings → Test notification. Pure, so each outcome the
 * main process can report is unit-tested without rendering the tab.
 */
import type { DesktopPlatform } from '../../utils/desktop-platform';

export interface TestNotificationResult {
  success: boolean;
  supported?: boolean;
  focus?: 'on' | 'off' | 'unknown';
  error?: string;
}

/** Only a Mac can say that Focus is on (services/focus-status.ts). */
export const FOCUS_ON_MESSAGE =
  'Sent, but Focus (Do Not Disturb) is on, so your Mac put it in Notification Center without showing it. ' +
  'Turn Focus off in Control Center, or allow Sarv Inbox under System Settings, Focus.';

/** Sent, and what to look at when nothing appeared: the places differ per system. */
export const SENT_MESSAGE: Record<DesktopPlatform, string> = {
  mac:
    'Sent. If you did not see it, open System Settings, Notifications, Sarv Inbox and allow notifications. ' +
    'Check also that no Focus is on. While Sarv Inbox is the window in front, look in Notification Center.',
  windows:
    'Sent. If you did not see it, open Settings, System, Notifications and turn them on for Sarv Inbox. ' +
    'Check also that Do not disturb (Focus assist on Windows 10) is off.',
  linux:
    'Sent. If you did not see it, open the notification settings of your desktop and allow Sarv Inbox. ' +
    'Check also that Do Not Disturb is off.',
};

export const UNSUPPORTED_MESSAGE = 'This computer cannot show notifications from Sarv Inbox.';

export const FAILED_MESSAGE = 'The test notification could not be sent.';

export function describeTestNotificationResult(res: TestNotificationResult | null | undefined, platform: DesktopPlatform): string {
  if (res?.success && res.supported) return res.focus === 'on' ? FOCUS_ON_MESSAGE : SENT_MESSAGE[platform];
  if (res && res.supported === false) return UNSUPPORTED_MESSAGE;
  return res?.error || FAILED_MESSAGE;
}
