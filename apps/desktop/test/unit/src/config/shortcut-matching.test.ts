// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';

import {
  displayKey, findShortcut, getGotoShortcutHint, getGotoShortcutHints, getShortcutHints, gotoKeyHints, saveCustomBindings,
} from '../../../../src/config/keyboard-shortcuts';

/**
 * Which key press runs which shortcut, and which keys the app tells the user to
 * press. What breaks if this file goes red: a tooltip says d opens Drafts and d
 * deletes the open mail, or a key the user chose in Settings never works.
 */

const pressed = (key: string, shiftKey = false) => findShortcut({ key, shiftKey })?.action;

beforeEach(() => localStorage.clear());

describe('the keys the app tells the user to press', () => {
  // THE regression (ui-consistency-4, settings-11): the Drafts tooltip offered
  // "d", which moved the open mail to Trash; "a" for All Mail replied to everyone.
  it('offers a "Go To" key on its own only when no action has it', () => {
    expect(getGotoShortcutHints('drafts')).toEqual(['g then d']);
    expect(getGotoShortcutHints('all')).toEqual(['g then a']);
    expect(getGotoShortcutHints('starred')).toEqual(['g then s']);
    expect(getGotoShortcutHints('snoozed')).toEqual(['g then b']);
    expect(getGotoShortcutHints('inbox')).toEqual(['i', 'g then i']);
    expect(getGotoShortcutHints('sent')).toEqual(['t', 'g then t']);
  });

  // Breaks: the hint is decided from the defaults, and lies to a user who moved keys.
  it('decides it from the keys the user has', () => {
    saveCustomBindings({ shortcuts: { DELETE: ['x', '#'], ARCHIVE: ['t'] }, goto: { inbox: ['e'], starred: ['Y'], all: ['!'] } });
    expect(getGotoShortcutHints('drafts')).toEqual(['d', 'g then d']);
    expect(getGotoShortcutHints('sent')).toEqual(['g then t']);
    expect(getGotoShortcutHints('inbox')).toEqual(['e', 'g then e']);
    expect(getGotoShortcutHints('starred')).toEqual(['Shift+Y', 'g then Shift+Y']);
    expect(getGotoShortcutHints('all')).toEqual(['g then !']);
    expect(getGotoShortcutHint('drafts')).toBe('g then d');
  });

  // Breaks: a g saved for a folder is offered on its own, where it only starts a sequence.
  it('never offers g on its own', () => {
    expect(gotoKeyHints('g')).toEqual(['g then g']);
  });

  // Every hint shown must do what it says.
  it('offers no key that runs an action', () => {
    for (const target of ['inbox', 'starred', 'all', 'sent', 'drafts', 'snoozed'] as const) {
      const [first] = getGotoShortcutHints(target);
      if (!first.startsWith('g then')) expect(pressed(first), target).toBeUndefined();
    }
  });

  // Breaks: Settings and the tooltips say M, and the user presses m.
  it('shows a capital as the two keys it takes', () => {
    expect(displayKey('M')).toBe('Shift+M');
    expect(displayKey('Ü')).toBe('Shift+Ü');
    for (const [key, shown] of [['m', 'm'], ['?', '?'], ['1', '1'], ['Backspace', '⌫'], ['F5', 'F5'], [' ', 'Space']]) expect(displayKey(key)).toBe(shown);
    saveCustomBindings({ shortcuts: { MARK_READ: ['m'], ARCHIVE: ['M'] } });
    expect(getShortcutHints('MARK_READ')).toEqual(['m']);
    expect(getShortcutHints('ARCHIVE')).toEqual(['Shift+M']);
  });
});

describe('a key the user chose', () => {
  // THE regression (settings-10, ui-consistency-18): "Mark as Read" kept asking
  // for Shift, so m did nothing, and Shift+M was not m.
  it('works as it was typed, with or without Shift', () => {
    saveCustomBindings({ shortcuts: { MARK_READ: ['m'], ARCHIVE: ['Y'], STAR_TOGGLE: ['&'] } });
    expect(pressed('m')).toBe('MARK_READ');
    expect(pressed('Y', true)).toBe('ARCHIVE');
    expect(pressed('y')).toBeUndefined();
    expect(pressed('&')).toBe('STAR_TOGGLE');
    expect(pressed('&', true)).toBe('STAR_TOGGLE');
    // The keys that were replaced no longer run it.
    expect(pressed('e')).toBeUndefined();
    expect(pressed('I', true)).toBeUndefined();
  });

  // Breaks: Shift+Backspace or Shift+Arrow deletes or moves through mail.
  it('refuses Shift when it is a named key', () => {
    saveCustomBindings({ shortcuts: { ARCHIVE: ['F8', 'End'], MARK_READ: ['F9'] } });
    expect(pressed('F8')).toBe('ARCHIVE');
    expect(pressed('F8', true)).toBeUndefined();
    expect(pressed('End', true)).toBeUndefined();
    expect(pressed('F9')).toBe('MARK_READ');
    // Saved before this rule, it needed Shift: that press keeps working.
    expect(pressed('F9', true)).toBe('MARK_READ');
  });

  // Breaks: adding a key to an action loosens the keys it already had.
  it('leaves the other keys of the action as they were', () => {
    saveCustomBindings({ shortcuts: { DELETE: ['d', '#', 'Backspace', 'Delete', 'z'], MARK_READ: ['I', 'm'] } });
    expect(pressed('z')).toBe('DELETE');
    expect(pressed('Backspace')).toBe('DELETE');
    expect(pressed('Backspace', true)).toBeUndefined();
    expect(pressed('d', true)).toBeUndefined();
    expect(pressed('I', true)).toBe('MARK_READ');
    expect(pressed('I')).toBeUndefined();
  });
});

describe('the default keys', () => {
  // Breaks: Shift+Delete trashes mail, Shift+Enter opens it.
  it.each(['Backspace', 'Delete', 'Enter', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Escape'])('%s refuses Shift', (key) => {
    expect(pressed(key)).toBeDefined();
    expect(pressed(key, true)).toBeUndefined();
  });

  // Breaks: with Caps Lock on, a plain i marks mail as read instead of doing nothing.
  it('a letter asks for the Shift it was given', () => {
    expect(pressed('I', true)).toBe('MARK_READ');
    expect(pressed('I')).toBeUndefined();
    expect(pressed('e', true)).toBeUndefined();
    expect(pressed('r')).toBe('REPLY_DEFAULT');
    expect(pressed('R', true)).toBe('REPLY_DEFAULT_POPUP');
  });

  // Breaks: a or Shift+A, the keys that always answer everyone, or 1, the one that
  // always answers the sender, get another meaning.
  it('a, Shift+A and 1 say themselves whom they answer', () => {
    expect(pressed('a')).toBe('REPLY_ALL');
    expect(pressed('A', true)).toBe('REPLY_ALL_POPUP');
    expect(pressed('1')).toBe('REPLY');
  });

  // THE regression (ui-consistency-18): on a German keyboard / is Shift+7, on a
  // French one 1 is Shift+&, and both did nothing.
  it('a sign or digit works however the keyboard makes it', () => {
    for (const shift of [false, true]) {
      expect(pressed('/', shift)).toBe('FOCUS_SEARCH');
      expect(pressed('1', shift)).toBe('REPLY');
      expect(pressed('#', shift)).toBe('DELETE');
      expect(pressed('!', shift)).toBe('SPAM');
      expect(pressed('?', shift)).toBe('SHORTCUTS_HELP');
      expect(pressed('+', shift)).toBe('MARK_IMPORTANT');
    }
  });

  it('a key with no shortcut is none', () => {
    expect(pressed('q')).toBeUndefined();
  });
});

describe('r and Shift+R for a user with own keys', () => {
  // Breaks: an update takes a key away from what the user gave it to, and the
  // press that starred a mail opens an answer instead.
  it.each([
    ['one action', { shortcuts: { STAR_TOGGLE: ['r'] } }, 'STAR_TOGGLE', 'REPLY_DEFAULT_POPUP'],
    ['its capital', { shortcuts: { MARK_READ: ['R'] } }, 'REPLY_DEFAULT', 'MARK_READ'],
    ['reply all, as an older version stored it', { shortcuts: { REPLY_ALL: ['r', 'a', 'y'], REPLY_ALL_POPUP: ['R'] } }, 'REPLY_ALL', 'REPLY_ALL_POPUP'],
    ['another reply', { shortcuts: { REPLY: ['1', 'r'] } }, 'REPLY', 'REPLY_DEFAULT_POPUP'],
    ['a folder', { goto: { sent: ['r'] } }, undefined, 'REPLY_DEFAULT_POPUP'],
    ['nothing: only other keys were changed', { shortcuts: { ARCHIVE: ['y'] }, goto: { sent: ['z'] } }, 'REPLY_DEFAULT', 'REPLY_DEFAULT_POPUP'],
  ])('%s keeps them', (_what, bindings, small, capital) => {
    saveCustomBindings(bindings as never);
    const stored = localStorage.getItem('sarvinbox-keyboard-shortcuts');
    expect(pressed('r')).toBe(small);
    expect(pressed('R', true)).toBe(capital);
    // Breaks: going back to an older version finds the user's keys rewritten.
    expect(localStorage.getItem('sarvinbox-keyboard-shortcuts')).toBe(stored);
  });

  // Breaks: r given to a folder opens an answer, or its hint hides that r works alone.
  it('a folder on r works on its own and says so', () => {
    saveCustomBindings({ goto: { sent: ['r'] } });
    expect(getGotoShortcutHints('sent')).toEqual(['r', 'g then r']);
    expect(getShortcutHints('REPLY_DEFAULT')).toEqual([]);
  });

  // Breaks: a key the user chose for the reply itself is ignored.
  it('the reply can have keys of its own', () => {
    saveCustomBindings({ shortcuts: { REPLY_DEFAULT: ['y'], REPLY_DEFAULT_POPUP: ['Y'] } });
    expect(pressed('y')).toBe('REPLY_DEFAULT');
    expect(pressed('Y', true)).toBe('REPLY_DEFAULT_POPUP');
    expect(pressed('r')).toBeUndefined();
  });
});
