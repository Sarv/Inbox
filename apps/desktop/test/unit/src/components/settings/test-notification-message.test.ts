import { describe, expect, it } from 'vitest';

import {
  FAILED_MESSAGE,
  FOCUS_ON_MESSAGE,
  SENT_MESSAGE,
  UNSUPPORTED_MESSAGE,
  describeTestNotificationResult,
} from '../../../../../src/components/settings/test-notification-message';

const PLATFORMS = ['mac', 'windows', 'linux'] as const;

// The line under Settings → Test notification. Its whole job is to explain why
// no banner appeared, so each outcome must reach the right text.
describe('describeTestNotificationResult', () => {
  // Breaks: Focus silently eats the toast and the user is told it was sent.
  it('names Focus / Do Not Disturb when it is on', () => {
    expect(describeTestNotificationResult({ success: true, supported: true, focus: 'on' }, 'mac')).toBe(FOCUS_ON_MESSAGE);
    expect(FOCUS_ON_MESSAGE).toMatch(/Focus/);
  });

  // Breaks: users without Focus on get no pointer to the other OS settings.
  it('falls back to the general checklist when Focus is off or unknown', () => {
    expect(describeTestNotificationResult({ success: true, supported: true, focus: 'off' }, 'mac')).toBe(SENT_MESSAGE.mac);
    expect(describeTestNotificationResult({ success: true, supported: true, focus: 'unknown' }, 'mac')).toBe(SENT_MESSAGE.mac);
    // An older main process that doesn't send `focus` yet.
    expect(describeTestNotificationResult({ success: true, supported: true }, 'mac')).toBe(SENT_MESSAGE.mac);
  });

  // Breaks: a Windows or Linux user who saw nothing is sent to System Settings
  // and Notification Center, which their computer does not have.
  it('names the places of the user’s own system', () => {
    const sent = (platform: (typeof PLATFORMS)[number]) => describeTestNotificationResult({ success: true, supported: true, focus: 'unknown' }, platform);
    expect(sent('mac')).toMatch(/System Settings.*Focus.*Notification Center/);
    expect(sent('windows')).toMatch(/Settings, System, Notifications.*Do not disturb/);
    expect(sent('linux')).toMatch(/notification settings of your desktop.*Do Not Disturb/);
    for (const other of ['windows', 'linux'] as const) expect(sent(other)).not.toMatch(/System Settings|Notification Center|macOS|\bMac\b/);
  });

  // Breaks: a platform with no notification support reads as success.
  it('reports unsupported', () => {
    expect(describeTestNotificationResult({ success: true, supported: false }, 'linux')).toBe(UNSUPPORTED_MESSAGE);
    for (const word of ['macOS', 'Mac', 'Windows', 'Linux']) expect(UNSUPPORTED_MESSAGE).not.toContain(word);
  });

  // Breaks: a main-process error is replaced by a vague message, or crashes on null.
  it('surfaces the error text, with a generic fallback', () => {
    expect(describeTestNotificationResult({ success: false, error: 'boom' }, 'mac')).toBe('boom');
    expect(describeTestNotificationResult({ success: false }, 'mac')).toBe(FAILED_MESSAGE);
    expect(describeTestNotificationResult(null, 'mac')).toBe(FAILED_MESSAGE);
    expect(describeTestNotificationResult(undefined, 'mac')).toBe(FAILED_MESSAGE);
  });
});
