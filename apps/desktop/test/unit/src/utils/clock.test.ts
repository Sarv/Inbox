import { afterEach, describe, expect, it } from 'vitest';

import { formatFullDate, formatRelativeDate, messageAccessibleName } from '../../../../src/components/email-detail/utils';
import { clockArgument, clockFromArguments, clockPattern, clockTime, dateAndTime, dateRange, setSystemClock } from '../../../../src/utils/clock';
import { describeFollowUp, followUpStatusText } from '../../../../src/utils/follow-up-presets';
import { formatSendTime, sendLaterPresets, snoozePresets, updateReminderPresets } from '../../../../src/utils/time-presets';
import { onClock } from '../../../helpers/clock';

/**
 * One way of writing the time in the whole app, the computer's own (LT-121). Broken, 22:30 and
 * 10:30 PM stand side by side in one window.
 */
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const plain = (text: string) => text.replace(/\u2009/g, ' ');

describe('the clock of the computer', () => {
  let restore = () => {};
  afterEach(() => restore());

  it('writes 12 hours with AM and PM, whichever English the date is in', () => {
    restore = onClock({ hourCycle: 'h12', language: 'en-GB' });
    expect([clockTime(at(24, 8)), clockTime(at(24, 0)), clockTime(at(24, 13, 5))]).toEqual(['8:00 AM', '12:00 AM', '1:05 PM']);
    expect(dateAndTime(at(25, 8))).toBe('25 Dec 2026, 8:00 AM');
    expect(plain(dateRange(at(25, 13), at(25, 14)))).toBe('1:00 – 2:00 PM');
    expect(formatSendTime(at(25, 8) / 1000)).toMatch(/^Fri,? 25 Dec,? 8:00 AM$/);
  });

  it('writes 24 hours with two digits, never 24:00', () => {
    restore = onClock({ hourCycle: 'h23', language: 'en-US' });
    expect([clockTime(at(24, 8)), clockTime(at(24, 0)), clockTime(at(24, 13, 5))]).toEqual(['08:00', '00:00', '13:05']);
    expect(dateAndTime(at(25, 20))).toBe('Dec 25, 2026, 20:00');
    expect(plain(dateRange(at(25, 13), at(25, 14)))).toBe('13:00 – 14:00');
    // A date alone has no clock.
    expect(dateRange(at(24, 12), at(25, 12), { day: 'numeric', month: 'short' })).toMatch(/^Dec 24\s–\s25$/);
  });

  // Breaks: a list, the reader, a reminder or a menu keeps AM and PM on a 24-hour computer.
  it('is the clock of every text with a time in it', () => {
    const now = new Date(at(24, 9));
    const texts = () => [
      formatFullDate(at(24, 22, 30) / 1000), messageAccessibleName({ fromName: 'A', date: at(24, 22, 30) / 1000 }), formatRelativeDate(Date.now() / 1000 - 5 * 86_400),
      describeFollowUp({ at: at(28, 22) / 1000 })!, followUpStatusText({ status: 'waiting', sentAt: 0, dueAt: at(28, 22) / 1000 }),
      ...[...snoozePresets(now), ...sendLaterPresets(now), ...updateReminderPresets(now)].map((preset) => preset.sublabel),
    ];
    for (const text of texts()) expect(text).toMatch(/\d [AP]M/);
    restore = onClock({ hourCycle: 'h23' });
    for (const text of texts()) { expect(text).toMatch(/\d\d:\d\d/); expect(text).not.toMatch(/[AP]M/); }
    expect(clockPattern()).toBe('HH:mm');
  });
});

describe('how the window is told', () => {
  // Breaks: the window never hears of the clock, or takes something else on its command line for it.
  it('is told by an argument, and ignores anything that is not a clock', () => {
    const clock = { hourCycle: 'h23', language: 'en-GB' } as const;
    expect(clockFromArguments(['app', '--x=1', clockArgument(clock)])).toEqual(clock);
    expect(clockFromArguments([clockArgument({ hourCycle: 'h12' })])).toEqual({ hourCycle: 'h12' });
    expect(clockFromArguments(['--sarv-clock=h12,<b>'])).toEqual({ hourCycle: 'h12' });
    for (const args of [[], ['--sarv-clock='], ['--sarv-clock=h99,en']]) expect(clockFromArguments(args)).toBeNull();
  });

  it('keeps the clock of twelve hours when nothing was said', () => {
    setSystemClock(null);
    setSystemClock(undefined);
    expect(clockPattern()).toBe('h:mm a');
  });
});
