// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { desktopPlatform } from '../../../../src/utils/desktop-platform';

// What breaks if this goes red: a Windows or Linux user is told to look in
// "System Settings", or a Mac user in "Settings, System, Notifications".
afterEach(() => vi.unstubAllGlobals());

describe('desktopPlatform', () => {
  it.each([
    ['MacIntel', 'mac'],
    ['Win32', 'windows'],
    ['Linux x86_64', 'linux'],
    ['', 'linux'],
  ])('%s is %s', (platform, expected) => {
    vi.stubGlobal('navigator', { platform });
    expect(desktopPlatform()).toBe(expected);
  });
});
