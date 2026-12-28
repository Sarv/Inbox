// @vitest-environment happy-dom
import type { EmailRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useKeyboardShortcuts } from '../../../../src/hooks/useKeyboardShortcuts';
import { useEmailStore } from '../../../../src/store/email-store';
import { readerPlace } from '../../../../src/store/reader-place';
import { setQuietElectronAPI } from '../../../helpers/mail-window';
import { act, cleanup, render } from '../../../helpers/render';

/**
 * The left and right keys while a mail is open.
 *
 * What breaks if this file goes red: a key pressed to read on opens (and marks
 * read) a mail at the other end of the list.
 */
let clock = 2_000_000_000;
const row = (id: string) => ({
  id, threadId: `t-${id}`, tags: '|INBOX|', messageId: `<${id}@example.test>`, date: --clock, subject: id, fromAddress: 'ann@example.test', fromName: 'Ann',
}) as unknown as EmailRecord;
const LIST = ['a', 'b', 'c', 'd'].map(row);
const initial = useEmailStore.getState();
const selectEmail = vi.fn();

function Probe() {
  useKeyboardShortcuts({ setActiveSection: vi.fn(), focusSearch: vi.fn() });
  return null;
}
const press = (key: string) => act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
const opened = () => selectEmail.mock.calls.map(([id]) => id);

/** `id` open, as the reader has it on screen, over the Inbox. */
const show = (id: string | null, view: Record<string, unknown> = {}) => {
  useEmailStore.setState({
    ...initial, folders: [{ id: 'f-inbox', path: 'INBOX', name: 'Inbox' }], inboxType: 'default', selectedFolderId: 'f-inbox',
    emails: LIST, emailsTotal: LIST.length, hasMoreEmails: false, loadingMoreEmails: false, selectedEmailId: id, selectEmail, ...view,
  } as never, true);
  readerPlace(useEmailStore.getState());
  render(<Probe />);
};

beforeEach(() => { localStorage.clear(); setQuietElectronAPI({}); selectEmail.mockClear(); });
afterEach(cleanup);

describe('the arrow keys in an open mail', () => {
  it('open the mail beside it', () => {
    show('b');
    press('ArrowRight');
    press('ArrowLeft');
    expect(opened()).toEqual(['c', 'a']);
  });

  // THE regression (LT-037): the mail was moved away on another device, and the right key opened the
  // first one of the whole list and marked it read.
  it('open the mail beside the place it had when it has left the list', () => {
    show('c');
    act(() => useEmailStore.setState({ emails: LIST.filter((email) => email.id !== 'c'), emailsTotal: 3 } as never));
    press('ArrowRight');
    press('ArrowLeft');
    expect(opened()).toEqual(['d', 'b']);
  });

  // Breaks: a mail opened from a notification sends the reader to the top of a list it is not in.
  it('do nothing for a mail that came from no list', () => {
    show('elsewhere');
    press('ArrowRight');
    press('ArrowLeft');
    expect(opened()).toEqual([]);
  });

  // Breaks: after a search is typed over an open mail, the keys no longer get into its results.
  it('go into the list that was chosen after the mail was opened', () => {
    show('b');
    act(() => useEmailStore.setState({ searchQuery: 'elm', searchResults: LIST.slice(2) } as never));
    press('ArrowRight');
    press('ArrowLeft');
    expect(opened()).toEqual(['c', 'd']);
  });

  // Breaks: with nothing open, the down key no longer starts at the top of the list.
  it('leave the list alone when no mail is open, where the down key starts at the top', () => {
    show(null, { highlightedEmailId: null });
    press('ArrowRight');
    expect(opened()).toEqual([]);
    press('ArrowDown');
    expect(useEmailStore.getState().highlightedEmailId).toBe('a');
  });

  // THE regression (LT-089): click Starred, press j, then Enter: the folder opens again, no mail does.
  it('take the focus off the folder that was clicked, so that Enter opens the mail', () => {
    show(null, { highlightedEmailId: 'a' });
    const folder = document.body.appendChild(document.createElement('button'));
    folder.focus();
    const pressAt = (target: Element, key: string) => act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
    pressAt(folder, 'j');
    expect(document.activeElement).toBe(document.body);
    pressAt(document.activeElement!, 'Enter');
    expect(opened()).toEqual(['b']);
    folder.remove();
  });
});
