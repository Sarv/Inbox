// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ActionNotice } from '../../../../src/components/ActionNotice';
import { ACTION_NOTICE_MS, clearActionNotice, showActionNotice } from '../../../../src/store/action-notice';
import { isWindowCovered } from '../../../../src/utils/keyboard-scope';
import { act, cleanup, render } from '../../../helpers/render';

/** The sentence that says why a key or button did nothing. */
beforeEach(() => { vi.useFakeTimers(); act(clearActionNotice); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const text = () => document.querySelector('[role="status"]')?.textContent;

describe('ActionNotice', () => {
  // Breaks: the sentence never shows, or stays for ever over the mail.
  it('shows the sentence, then takes it away', () => {
    render(<ActionNotice />);
    expect(text()).toBe('');
    act(() => showActionNotice('This mail is already archived.'));
    expect(text()).toBe('This mail is already archived.');
    act(() => { vi.advanceTimersByTime(ACTION_NOTICE_MS); });
    expect(text()).toBe('');
  });

  // Breaks: the second press of the same key shows a sentence that vanishes at once.
  it('starts its time again when the same sentence comes back', () => {
    render(<ActionNotice />);
    act(() => showActionNotice('Nothing to do.'));
    act(() => { vi.advanceTimersByTime(ACTION_NOTICE_MS - 100); });
    act(() => showActionNotice('Nothing to do.'));
    act(() => { vi.advanceTimersByTime(ACTION_NOTICE_MS - 100); });
    expect(text()).toBe('Nothing to do.');
    act(() => { vi.advanceTimersByTime(100); });
    expect(text()).toBe('');
  });

  // Breaks: a failure and what to do about it, two lines long, is gone before it
  // was read, and the mail it speaks of is still there for no known reason.
  it('gives a long sentence the time it takes to read', () => {
    const long = 'Could not move 3 conversations to Trash. They are still where they were. Check the connection and try again.';
    render(<ActionNotice />);
    act(() => showActionNotice(long));
    act(() => { vi.advanceTimersByTime(ACTION_NOTICE_MS + 100); });
    expect(text()).toBe(long);
    act(() => { vi.advanceTimersByTime(long.length * 80); });
    expect(text()).toBe('');
  });

  // Breaks: a notice on screen counts as a dialog and switches every mail key off.
  it('does not stop the mail keys', () => {
    render(<ActionNotice />);
    act(() => showActionNotice('Nothing to do.'));
    expect(isWindowCovered()).toBe(false);
  });
});
