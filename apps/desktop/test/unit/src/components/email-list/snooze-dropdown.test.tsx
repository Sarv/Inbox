// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SnoozeDropdown } from '../../../../../src/components/email-list/SnoozeDropdown';
import { toEpochSeconds } from '../../../../../src/utils/time-presets';
import { cleanup, fire, render, typeInto } from '../../../../helpers/render';

/**
 * "Snooze until": the menu of Send later, with the snooze times.
 *
 * What breaks if this file goes red: snooze offers other times than it says,
 * takes a time that has passed, or a click in the menu opens the email behind it.
 */

/** A Wednesday, 14:20. */
const NOW = new Date(2026, 8, 23, 14, 20);
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const open = (props: Partial<Parameters<typeof SnoozeDropdown>[0]> = {}) => {
  const calls = { onClose: vi.fn(), onSnooze: vi.fn(), onUnsnooze: vi.fn(async () => {}), openRow: vi.fn() };
  const view = render(
    <div onClick={calls.openRow}><SnoozeDropdown emailId="e1" onSnooze={calls.onSnooze} onUnsnooze={calls.onUnsnooze} onClose={calls.onClose} {...props} /></div>,
  );
  const press = (label: string) => fire(view.all('button').find((button) => button.textContent?.startsWith(label)) ?? null, 'click');
  return { ...calls, view, press };
};

describe('the snooze menu', () => {
  // Breaks: "Next week" is a week from now, a Thursday afternoon, and there is no way to snooze for today.
  it('offers later today, tomorrow, the weekend and Monday', () => {
    const { view, press, onSnooze, onClose, openRow } = open();
    expect(view.all('button').map((button) => button.textContent)).toEqual([
      'Later today5:30 PM', 'TomorrowThu, 8:00 AM', 'This weekendSat, 9:00 AM', 'Next weekMon, Sep 28, 8:00 AM', 'Pick date & time',
    ]);
    press('Next week');
    expect(onSnooze).toHaveBeenCalledExactlyOnceWith('e1', toEpochSeconds(new Date(2026, 8, 28, 8, 0)));
    expect(onClose).toHaveBeenCalledOnce();
    // The heading between the buttons is no way into the email either.
    fire(view.find('[role="dialog"]'), 'click');
    expect(openRow).not.toHaveBeenCalled();
  });

  // Breaks (workflow-tools-18): today at 10:00, picked at 14:20, takes the mail
  // away and brings it back within the minute, as unread.
  it('does not take a time that has passed, and says so', () => {
    const { view, press, onSnooze } = open();
    press('Pick date & time');
    const [date, time] = [view.byLabel('Snooze date') as HTMLInputElement, view.byLabel('Snooze time') as HTMLInputElement];
    expect([date.value, time.value]).toEqual(['2026-09-24', '09:00']);
    typeInto(date, '2026-09-23');
    expect(view.find('[role="alert"]')?.textContent).toContain('already passed');
    press('Snooze');
    expect(onSnooze).not.toHaveBeenCalled();
    typeInto(time, '18:00');
    expect(view.find('[role="alert"]')).toBeNull();
    press('Snooze');
    expect(onSnooze).toHaveBeenCalledExactlyOnceWith('e1', toEpochSeconds(new Date(2026, 8, 23, 18, 0)));
  });

  // Breaks: the ticked rows are snoozed one by one, or only the first.
  it('hands the time to the bar for all ticked rows', () => {
    const onBulkSnooze = vi.fn();
    const { press, onSnooze } = open({ emailId: undefined, onBulkSnooze });
    press('Tomorrow');
    expect(onBulkSnooze).toHaveBeenCalledExactlyOnceWith(toEpochSeconds(new Date(2026, 8, 24, 8, 0)));
    expect(onSnooze).not.toHaveBeenCalled();
    // Nothing to snooze: nothing happens.
    const lone = open({ emailId: undefined });
    lone.press('Tomorrow');
    expect(lone.onSnooze).not.toHaveBeenCalled();
  });

  // Breaks: snoozed mail cannot be taken back, or mail that is not snoozed offers it.
  it('takes a snooze back', () => {
    expect(open().view.all('button').map((button) => button.textContent)).not.toContain('Remove snooze');
    cleanup();
    const { press, onUnsnooze, onClose, openRow } = open({ isSnoozed: true });
    press('Remove snooze');
    expect(onUnsnooze).toHaveBeenCalledExactlyOnceWith('e1');
    expect(onClose).toHaveBeenCalledOnce();
    expect(openRow).not.toHaveBeenCalled();
  });
});
