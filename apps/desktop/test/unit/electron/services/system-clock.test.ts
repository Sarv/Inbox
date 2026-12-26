import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ region: 'en-IN', language: 'en-GB', defaults: {} as Record<string, boolean>, fails: false }));
vi.mock('electron', () => ({
  app: { getSystemLocale: () => h.region, getLocale: () => h.language },
  systemPreferences: { getUserDefault: (name: string) => { if (h.fails) throw new Error('no defaults'); return h.defaults[name] ?? false; } },
}));

import { readSystemClock } from '../../../../electron/services/system-clock';

/**
 * Whether this computer shows 1:30 PM or 13:30 (LT-121). Wrong, and the whole app writes
 * the time another way than the computer's own clock beside it.
 */
describe('readSystemClock', () => {
  const platform = process.platform;
  const on = (name: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value: name });
  beforeEach(() => { Object.assign(h, { region: 'en-IN', language: 'en-GB', defaults: {}, fails: false }); on('win32'); });
  afterEach(() => on(platform));

  // Breaks: a computer set to India, whose interface language is en-GB, reads 22:30.
  it.each([['en-IN', 'h12'], ['en-US', 'h12'], ['en-GB', 'h23'], ['de-DE', 'h23'], ['ja-JP', 'h23']])('takes the hours of the region %s: %s', (region, hourCycle) => {
    h.region = region;
    expect(readSystemClock().hourCycle).toBe(hourCycle);
  });

  // Breaks: the 24-hour switch of a Mac, or its opposite, is ignored; or Windows is asked for it.
  it('lets the switch of a Mac overrule the region', () => {
    h.defaults = { AppleICUForce24HourTime: true };
    expect(readSystemClock().hourCycle).toBe('h12');
    on('darwin');
    expect(readSystemClock().hourCycle).toBe('h23');
    Object.assign(h, { region: 'de-DE', defaults: { AppleICUForce12HourTime: true } });
    expect(readSystemClock().hourCycle).toBe('h12');
    h.defaults = {};
    expect(readSystemClock().hourCycle).toBe('h23');
  });

  // Breaks: German month names stand between English labels, or an American reads 25 Dec.
  it('writes dates in the English of the interface, or in day-first English for another language', () => {
    h.language = 'en-US';
    expect(readSystemClock().language).toBe('en-US');
    h.language = 'de';
    expect(readSystemClock().language).toBe('en-GB');
  });

  // Breaks: a setting that cannot be read keeps the window from opening.
  it('is the clock of twelve hours when nothing can be read', () => {
    on('darwin');
    h.fails = true;
    expect(readSystemClock()).toEqual({ hourCycle: 'h12', language: 'en-GB' });
    h.fails = false;
    h.region = '';
    on('linux');
    expect(readSystemClock().hourCycle).toBe('h12');
  });
});
