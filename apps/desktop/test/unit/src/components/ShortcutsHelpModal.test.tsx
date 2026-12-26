// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ShortcutsHelpModal } from '../../../../src/components/ShortcutsHelpModal';
import { saveCustomBindings } from '../../../../src/config/keyboard-shortcuts';
import { showActionNotice } from '../../../../src/store/action-notice';
import { act, cleanup, render } from '../../../helpers/render';

/**
 * The window of the ? key. What breaks if this file goes red: it teaches keys
 * the user has changed, or it cannot be closed the way it was opened.
 */

beforeEach(() => localStorage.clear());
afterEach(cleanup);

const open = () => {
  const mounted = render(<ShortcutsHelpModal />);
  act(() => { document.dispatchEvent(new CustomEvent('sarvinbox:shortcuts-help')); });
  return mounted;
};
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const press = (key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  act(() => { document.body.dispatchEvent(event); });
  return event;
};
/** The keys shown beside a description. */
const keysFor = (text: string) => {
  const label = [...dialog()!.querySelectorAll('span')].find((el) => el.textContent === text)!;
  return [...label.parentElement!.querySelectorAll('kbd')].map((el) => el.textContent);
};

describe('the shortcuts window', () => {
  // Breaks: a screen reader does not say a window opened, and the mail keys
  // still act behind it.
  it('is a named dialog', () => {
    open();
    expect(dialog()!.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dialog()!.getAttribute('aria-labelledby')!)?.textContent).toBe('Keyboard Shortcuts');
  });

  // THE regression (ui-consistency-19): it listed the default keys, and a
  // capital without saying Shift.
  it('shows the keys the user has', () => {
    saveCustomBindings({ shortcuts: { ARCHIVE: ['y'], SPAM: ['Z'] }, goto: { inbox: ['h', 'i'] } });
    open();
    expect(keysFor('Archive selected email')).toEqual(['y']);
    expect(keysFor('Mark as spam')).toEqual(['Shift+Z']);
    expect(keysFor('Mark selected email as read')).toEqual(['Shift+I']);
    expect(keysFor('Go to Inbox')).toEqual(['h', 'g then h', 'i', 'g then i']);
    expect(keysFor('Go to Drafts')).toEqual(['g then d']);
  });

  // Breaks: somebody who gave r another meaning reads a reply line with no key beside it.
  it('leaves out an action without a key', () => {
    const lines = () => [...dialog()!.querySelectorAll('span')].map((el) => el.textContent).filter((text) => text?.startsWith('Inline reply to the sender or to everyone'));
    open();
    expect(lines()).toHaveLength(1);
    press('Escape');
    saveCustomBindings({ shortcuts: { ARCHIVE: ['r'] } });
    act(() => { document.dispatchEvent(new CustomEvent('sarvinbox:shortcuts-help')); });
    expect(lines()).toEqual([]);
    expect(keysFor('Archive selected email')).toEqual(['r']);
  });

  // Breaks: keys changed while the app runs are shown only after a restart.
  it('reads the keys again each time it opens', () => {
    open();
    press('Escape');
    saveCustomBindings({ shortcuts: { ARCHIVE: ['y'] } });
    act(() => { document.dispatchEvent(new CustomEvent('sarvinbox:shortcuts-help')); });
    expect(keysFor('Archive selected email')).toEqual(['y']);
  });

  // THE regression (ui-consistency-19): the window says ? closes it, and it did not.
  it.each([['?', { shiftKey: true }], ['Escape', {}]])('%s closes it, and the press goes no further', (key, init) => {
    open();
    const behind = vi.fn();
    document.addEventListener('keydown', behind);
    const event = press(key, init);
    document.removeEventListener('keydown', behind);
    expect(dialog()).toBeNull();
    expect(event.defaultPrevented).toBe(true);
    expect(behind).not.toHaveBeenCalled();
  });

  // Breaks: a user who gave the window another key cannot close it with that key.
  it('closes with the key the user gave it', () => {
    saveCustomBindings({ shortcuts: { SHORTCUTS_HELP: ['F1'] } });
    open();
    press('?', { shiftKey: true });
    expect(dialog()).not.toBeNull();
    press('F1');
    expect(dialog()).toBeNull();
  });

  // Breaks: holding ? opens and closes the window many times a second, or
  // another key closes it.
  it('stays open for a held ? and for other keys', () => {
    open();
    press('?', { shiftKey: true, repeat: true });
    press('?', { shiftKey: true, metaKey: true });
    press('e');
    expect(dialog()).not.toBeNull();
  });

  // Breaks: the mouse cannot close it.
  it('closes with its button and with a click beside it, not inside it', () => {
    const mounted = open();
    act(() => dialog()!.click());
    expect(dialog()).not.toBeNull();
    act(() => mounted.byLabel('Close')!.click());
    expect(dialog()).toBeNull();
    act(() => { document.dispatchEvent(new CustomEvent('sarvinbox:shortcuts-help')); });
    act(() => dialog()!.parentElement!.click());
    expect(dialog()).toBeNull();
  });

  // Breaks: the sentence that says why a key did nothing has no place on screen.
  it('carries the notice also while it is closed', () => {
    render(<ShortcutsHelpModal />);
    act(() => showActionNotice('This mail is already archived.'));
    expect(document.querySelector('[role="status"]')?.textContent).toBe('This mail is already archived.');
  });
});
