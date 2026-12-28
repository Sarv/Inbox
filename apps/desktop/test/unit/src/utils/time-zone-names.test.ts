import { describe, expect, it, vi } from 'vitest';

import { defaultReminderMinutes, timeInOtherZone } from '../../../../src/utils/local-calendar';
import { currentTimeZoneName, findTimeZones, timeZoneNames } from '../../../../src/utils/time-zone-names';
import { clock } from '../../../helpers/clock';

const at = (text: string) => Date.parse(`${text}Z`);

describe('current time zone names', () => {
  // Breaks: a user in India looks for Asia/Kolkata and only finds Asia/Calcutta.
  it.each([['Asia/Calcutta', 'Asia/Kolkata'], ['Europe/Kiev', 'Europe/Kyiv'], ['Europe/Vilnius', 'Europe/Vilnius'], ['UTC', 'UTC'], ['constructor', 'constructor']])('names %s as %s', (zone, name) => {
    expect(currentTimeZoneName(zone)).toBe(name);
    // Asked again: the same answer from the cache.
    expect(currentTimeZoneName(zone)).toBe(name);
  });

  // Breaks: an older system that only knows the old name is given one it refuses, and no event can be saved.
  it('keeps the old name where the new one is unknown', async () => {
    vi.resetModules();
    const real = Intl.DateTimeFormat;
    const spy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locale, options) {
      if (options?.timeZone === 'Asia/Kolkata') throw new RangeError('Invalid time zone');
      return new real(locale, options);
    } as typeof Intl.DateTimeFormat);
    try {
      const fresh = await import('../../../../src/utils/time-zone-names');
      expect(fresh.currentTimeZoneName('Asia/Calcutta')).toBe('Asia/Calcutta');
    } finally { spy.mockRestore(); }
  });
});

describe('the list of time zones', () => {
  // Breaks: a zone is offered twice under two names, or the list is missing and the field offers nothing.
  it('has every zone once, by its current name', () => {
    const names = timeZoneNames();
    expect(names).toEqual([...new Set(names)].sort());
    for (const name of ['Asia/Kolkata', 'Europe/Kyiv', 'UTC', 'America/New_York']) expect(names).toContain(name);
    for (const name of ['Asia/Calcutta', 'Europe/Kiev']) expect(names).not.toContain(name);
  });
  it('is UTC alone where the system has no list, and a zone can still be typed', () => {
    const real = (Intl as { supportedValuesOf?: unknown }).supportedValuesOf;
    Object.assign(Intl, { supportedValuesOf: undefined });
    try { expect(timeZoneNames()).toEqual(['UTC']); } finally { Object.assign(Intl, { supportedValuesOf: real }); }
  });
});

describe('a time zone found by what somebody types', () => {
  // Breaks: "Search for a city" does not take a city (LT-126).
  it.each([
    ['new york', ['America/New_York']], ['  NEW_YORK ', ['America/New_York']], ['kolk', ['Asia/Kolkata']], ['calcutta', ['Asia/Kolkata']], ['buenos aires', ['America/Argentina/Buenos_Aires']],
    ['asia/tokyo', ['Asia/Tokyo']], ['Asia/Calcutta', ['Asia/Kolkata']], ['utc', ['UTC']], ['+05:30', ['+05:30']],
    // A whole city wins over a part of another's name.
    ['london', ['Europe/London']], ['Singapore', ['Asia/Singapore']],
    ['Moon base', []], ['', []], ['   ', []],
  ])('reads "%s"', (typed, found) => { expect(findTimeZones(typed)).toEqual(found); });
  // Breaks: one of several places is taken without asking.
  it('gives every zone that fits when it is not clear', () => {
    expect(findTimeZones('san')).toEqual(expect.arrayContaining(['America/Argentina/San_Juan', 'America/Santiago']));
  });
});

describe('the event\'s own time beside the user\'s', () => {
  // Breaks: a meeting in Vilnius does not say which clock the organizer meant.
  it('gives the time and zone only when the clocks read differently', () => {
    expect(timeInOtherZone(at('2026-10-21T07:30'), 'Europe/Vilnius', 'Asia/Kolkata')).toBe(`${clock('10:30')} Europe/Vilnius`);
    expect(timeInOtherZone(at('2026-10-21T07:30'), 'Asia/Calcutta', 'Asia/Kolkata')).toBeNull();
    // The same clock under another name says nothing new.
    expect(timeInOtherZone(at('2026-10-21T07:30'), 'Asia/Colombo', 'Asia/Kolkata')).toBeNull();
  });

  // Breaks: "Organizer time: 05:30 UTC" stands under most invitations, a clock nobody lives by (audit CAL-D17).
  it('leaves UTC out under any of its names, but not a place that happens to read the same', () => {
    for (const zone of ['UTC', 'Etc/UTC', 'GMT', 'Etc/GMT']) expect(timeInOtherZone(at('2026-01-21T07:30'), zone, 'Asia/Kolkata')).toBeNull();
    expect(timeInOtherZone(at('2026-01-21T07:30'), 'Europe/London', 'Asia/Kolkata')).toBe(`${clock('07:30')} Europe/London`);
    // The user's own clock is UTC: the organizer's still counts.
    expect(timeInOtherZone(at('2026-01-21T07:30'), 'Asia/Kolkata', 'UTC')).toBe(`${clock('13:00')} Asia/Kolkata`);
  });

  // Breaks: "23:00 America/New_York" for a meeting that is tomorrow morning here reads as tonight's.
  it('names the day when it is another one there', () => {
    expect(timeInOtherZone(at('2026-10-21T03:00'), 'America/New_York', 'Asia/Kolkata')).toBe(`Tue ${clock('23:00')} America/New_York`);
  });
});

describe('the default reminder', () => {
  it('is ten minutes until chosen, and None when that was chosen', () => {
    expect(defaultReminderMinutes({})).toBe(10);
    expect(defaultReminderMinutes({ defaultReminderMinutes: null })).toBeNull();
    expect(defaultReminderMinutes({ defaultReminderMinutes: 0 })).toBe(0);
  });
});
