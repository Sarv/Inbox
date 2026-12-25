// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KeyboardShortcutsTab } from '../../../../../src/components/settings/KeyboardShortcutsTab';
import { findShortcut, loadCustomBindings, saveCustomBindings } from '../../../../../src/config/keyboard-shortcuts';
import { isWindowCovered } from '../../../../../src/utils/keyboard-scope';
import { act, cleanup, render } from '../../../../helpers/render';

/**
 * Settings, Keyboard Shortcuts. What breaks if this file goes red: a key is
 * saved that never works, the page promises a key that does something else, or
 * keys the user chose before are lost.
 */

beforeEach(() => localStorage.clear());
afterEach(cleanup);

const mount = (updateSetting = vi.fn()) => ({
  ...render(<KeyboardShortcutsTab settings={{ keyboardShortcuts: true } as never} updateSetting={updateSetting} />), updateSetting,
});
const button = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
const click = (label: string) => act(() => button(label).click());
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const type = (key: string, shiftKey = false) =>
  act(() => { dialog()!.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })); });
const chips = (name: string) => [...button(`Edit the key for ${name}`).parentElement!.querySelectorAll('kbd')].map((el) => el.textContent);

describe('choosing a key', () => {
  // THE regression (settings-10): the page showed m, and m did nothing.
  it('saves a key that works for an action that had Shift', () => {
    mount();
    click('Edit the key for Mark as Read');
    type('m');
    expect(dialog()).toBeNull();
    expect(chips('Mark as Read')).toEqual(['m']);
    expect(loadCustomBindings().shortcuts).toEqual({ MARK_READ: ['m'] });
    expect(findShortcut({ key: 'm', shiftKey: false })?.action).toBe('MARK_READ');
  });

  // THE regression (ui-consistency-18): a capital was shown as if it needed no Shift.
  it('shows a capital as Shift and the letter, and the press of Shift alone chooses nothing', () => {
    mount();
    click('Add another key for Archive');
    type('Shift', true);
    expect(dialog()).not.toBeNull();
    type('M', true);
    expect(chips('Archive')).toEqual(['e', 'Shift+M']);
    expect(findShortcut({ key: 'M', shiftKey: true })?.action).toBe('ARCHIVE');
  });

  // THE regression (settings-10): g was accepted, and only ever starts "g then ...".
  it.each(['Edit the key for Archive', 'Edit the key for Go To Sent'])('refuses g and says why (%s)', (row) => {
    mount();
    click(row);
    type('g');
    expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/"g" starts the Go To shortcuts/);
    expect(loadCustomBindings()).toEqual({});
    type('y');
    expect(dialog()).toBeNull();
  });

  // Breaks: two actions share a key and one of them silently stops working.
  it('refuses a key that is taken, by an action or a folder', () => {
    mount();
    click('Edit the key for Archive');
    type('I', true);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('"Shift+I" is already used by "Mark as Read"');
    type('t');
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('"t" is already used by Go To "Sent"');
    type('Escape');
    expect(dialog()).toBeNull();
    expect(chips('Archive')).toEqual(['e']);
  });

  // THE regression (SET-D31): the same key went in twice ("e, y, y").
  it.each([
    ['Archive', 'e', '"e" is already set for "Archive"'],
    ['Go To Sent', 't', '"t" is already set for "Sent"'],
  ])('refuses a second time a key that %s has', (name, key, why) => {
    mount();
    click(`Add another key for ${name}`);
    type(key);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(why);
    expect(loadCustomBindings()).toEqual({});
    type('Escape');
    // Its own key again, in its own place, is no change and no mistake.
    click(`Edit the key for ${name}`);
    type(key);
    expect(dialog()).toBeNull();
    expect(loadCustomBindings()).toEqual({});
  });

  // THE regression (SET-D31): Cmd+K was taken as k, "already used by Move Up"; a
  // free letter was saved, and the combination then did nothing.
  it.each(['metaKey', 'ctrlKey', 'altKey'])('refuses a key together with %s, and says why', (held) => {
    mount();
    click('Add another key for Archive');
    act(() => { dialog()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', [held]: true, bubbles: true, cancelable: true })); });
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('A shortcut is a single key. It cannot be used together with Cmd, Ctrl or Alt.');
    expect(loadCustomBindings()).toEqual({});
    type('y');
    expect(chips('Archive')).toEqual(['e', 'y']);
  });

  // Breaks: while a key is being chosen, that key also acts on the mail behind.
  it('asks in a window that covers the app', () => {
    mount();
    expect(isWindowCovered()).toBe(false);
    click('Edit the key for Archive');
    expect(isWindowCovered()).toBe(true);
    expect(document.getElementById(dialog()!.getAttribute('aria-labelledby')!)?.textContent).toBe('Press a key');
  });

  // Breaks: a key the user chose before it became the default is forgotten with the next
  // change to any other row, and moves away when the default does.
  it('keeps a stored choice that is the default today', () => {
    saveCustomBindings({ shortcuts: { ARCHIVE: ['e'] }, goto: { sent: ['t'] } } as never);
    mount();
    click('Edit the key for Mark as Read');
    type('m');
    expect(loadCustomBindings()).toEqual({ shortcuts: { ARCHIVE: ['e'], MARK_READ: ['m'] }, goto: { sent: ['t'] } });
    // Going back to the default by hand is no choice of its own.
    click('Edit the key for Mark as Read');
    type('I', true);
    expect(loadCustomBindings().shortcuts).toEqual({ ARCHIVE: ['e'] });
  });

  // Breaks: keys chosen in an older version are gone, or a dead one is wiped.
  it('keeps every key that was saved before', () => {
    const saved = { shortcuts: { MARK_UNREAD: ['n'], STAR_TOGGLE: ['g'] }, goto: { inbox: ['h'] } };
    saveCustomBindings(saved as never);
    mount();
    expect(chips('Mark as Unread')).toEqual(['n']);
    expect(chips('Star / Unstar')).toEqual(['g']);
    click('Edit the key for Archive');
    type('y');
    expect(loadCustomBindings()).toEqual({ ...saved, shortcuts: { ...saved.shortcuts, ARCHIVE: ['y'] } });
  });
});

describe('the reply that follows the setting, for a user with an own key on r', () => {
  const OWN = { shortcuts: { STAR_TOGGLE: ['r'], MARK_IMPORTANT: ['R'] } };

  // Breaks: the page lists r twice, or a change to another row stores "no key" for
  // the reply, and r answers nobody for good.
  it('shows that the reply has no key, and stores nothing for it', () => {
    saveCustomBindings(OWN as never);
    mount();
    for (const name of ['Reply (Your Default)', 'Reply (Your Default, Popup)']) {
      expect(chips(name)).toEqual([]);
      expect(button(`Edit the key for ${name}`).parentElement!.textContent).toContain('No key');
    }
    click('Edit the key for Archive');
    type('y');
    expect(loadCustomBindings()).toEqual({ shortcuts: { ...OWN.shortcuts, ARCHIVE: ['y'] } });
  });

  // Breaks: r stays without a meaning until the app is started again.
  it('gives r back to the reply as soon as the other row lets go of it', () => {
    saveCustomBindings({ shortcuts: { STAR_TOGGLE: ['r'] } } as never);
    mount();
    click('Edit the key for Star / Unstar');
    type('y');
    expect(chips('Star / Unstar')).toEqual(['y']);
    expect(chips('Reply (Your Default)')).toEqual(['r']);
    expect(findShortcut({ key: 'r', shiftKey: false })?.action).toBe('REPLY_DEFAULT');
    expect(loadCustomBindings()).toEqual({ shortcuts: { STAR_TOGGLE: ['y'] } });
  });

  // Breaks: the reply cannot be given a key of its own.
  it('takes another key for the reply', () => {
    saveCustomBindings({ shortcuts: { STAR_TOGGLE: ['r'] } } as never);
    mount();
    click('Edit the key for Reply (Your Default)');
    type('y');
    expect(chips('Reply (Your Default)')).toEqual(['y']);
    expect(findShortcut({ key: 'y', shiftKey: false })?.action).toBe('REPLY_DEFAULT');
    expect(findShortcut({ key: 'r', shiftKey: false })?.action).toBe('STAR_TOGGLE');
  });
});

describe('the Go To keys', () => {
  // THE regression (settings-11): "each key works as a direct shortcut", and d
  // moved the mail to Trash.
  it('shows how each can be pressed, from the keys the user has', () => {
    mount();
    expect(chips('Go To Drafts')).toEqual(['g then d']);
    expect(chips('Go To Inbox')).toEqual(['i or g then i']);
    expect(document.body.textContent).not.toMatch(/works as a direct shortcut/);
    click('Edit the key for Delete');
    type('z');
    // Delete still has its other keys, and d is free now.
    expect(chips('Delete')).toEqual(['z', '#', '⌫', 'Del']);
    expect(chips('Go To Drafts')).toEqual(['d or g then d']);
  });

  // Breaks: a folder's key cannot be changed, added or removed.
  it('can be changed, added and removed', () => {
    mount();
    click('Add another key for Go To Sent');
    type('Y', true);
    expect(chips('Go To Sent')).toEqual(['t or g then t', 'Shift+Y or g then Shift+Y']);
    click('Remove the key t or g then t');
    expect(chips('Go To Sent')).toEqual(['Shift+Y or g then Shift+Y']);
    expect(loadCustomBindings().goto).toEqual({ sent: ['Y'] });
    click('Edit the key for Go To Sent');
    type('t');
    expect(loadCustomBindings()).toEqual({});
  });
});

describe('the rest of the page', () => {
  // Breaks: a key can be added and never taken away, or the last one is.
  it('removes a key while another is left', () => {
    mount();
    click('Remove the key #');
    expect(chips('Delete')).toEqual(['d', '⌫', 'Del']);
    expect(button('Remove the key e')).toBeNull();
  });

  // Breaks: Reset leaves some of the user's keys, or the switch does nothing.
  it('goes back to the defaults when asked, and switches the shortcuts off and on', () => {
    saveCustomBindings({ shortcuts: { ARCHIVE: ['y'] }, goto: { inbox: ['h'] } });
    const { updateSetting, all } = mount();
    act(() => all('button').find((el) => el.textContent?.includes('Reset to Defaults'))!.click());
    expect(chips('Archive')).toEqual(['e']);
    expect(chips('Go To Inbox')).toEqual(['i or g then i']);
    expect(loadCustomBindings()).toEqual({});
    act(() => all('input[type="radio"]')[1].click());
    expect(updateSetting).toHaveBeenCalledWith('keyboardShortcuts', false);
  });
});
