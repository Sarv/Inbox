// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The toolbar above the list and its menus.
//
// What breaks if this file goes red: Escape pressed to close a menu also
// closes the open email or jumps to the Inbox, or an icon in this toolbar has
// no name for a screen reader and no tooltip.

const h = vi.hoisted(() => ({ state: {} as Record<string, any> }));
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign((selector: (s: unknown) => unknown) => selector(h.state), { getState: () => h.state }),
}));
vi.mock('../../../../../src/components/FolderPicker', () => ({ FolderPicker: () => null }));
vi.mock('../../../../../src/components/ViewModeDropdown', () => ({ ViewModeDropdown: () => null }));

import { BulkActionBar } from '../../../../../src/components/email-list/BulkActionBar';
import { SnoozeDropdown } from '../../../../../src/components/email-list/SnoozeDropdown';
import type { BulkActionBarProps } from '../../../../../src/components/email-list/types';
import { useKeyboardShortcuts } from '../../../../../src/hooks/useKeyboardShortcuts';
import { clickInMailBody } from '../../../../helpers/click-in-mail-body';
import { act, cleanup, fire, render } from '../../../../helpers/render';

const handlers = {
  setShowViewModeDropdown: vi.fn(), onSelectAll: vi.fn(), onSelectBy: vi.fn(), onRefresh: vi.fn(), onBulkArchive: vi.fn(), onBulkDelete: vi.fn(),
  onBulkMarkRead: vi.fn(), onBulkMarkStarred: vi.fn(), onBulkMoveToSpam: vi.fn(), onBulkSnooze: vi.fn(), onBulkMoveToInbox: vi.fn(), onBulkMove: vi.fn(), onBulkCopy: vi.fn(),
};
const goTo = vi.fn();
function Bar(props: Partial<BulkActionBarProps> & { children?: React.ReactNode }) {
  useKeyboardShortcuts({ setActiveSection: goTo, focusSearch: vi.fn() });
  const { children, ...rest } = props;
  return <>
    <BulkActionBar selectedCount={2} totalCount={3} syncing={false} hasSelection allSelectedAreRead={false} showViewModeDropdown={false} {...handlers} {...rest} />
    {children}
  </>;
}
const press = (key: string, target: EventTarget = document.body) =>
  act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  h.state = {
    sendingStatus: null, selectedEmailId: 'open', highlightedEmailId: 'open', threadEmails: [], emails: [], searchResults: [], searchQuery: '',
    folders: [], getNavigationThreads: () => [], selectEmail: vi.fn(), clearSearch: vi.fn(),
  };
});
afterEach(cleanup);

// THE regression (LT-082): around a tooltip, which is an inline box, a plain block adds the room of
// a text line below it, and the three dots stood 3 px above the icons beside them.
it('puts no plain block around the menus of the bar', () => {
  const view = render(<Bar />);
  for (const label of ['More', 'Select by state']) {
    const menu = view.byLabel(label)!.closest('.relative')!;
    expect(menu.classList.contains('flex'), label).toBe(true);
  }
});

describe('BulkActionBar menus', () => {
  // Breaks: the press that closes the menu also closes the email behind it.
  it.each(['Select by state', 'More', 'Snooze'])('Escape closes the "%s" menu and nothing else; the next Escape reaches the mail', (label) => {
    const view = render(<Bar />);
    const menu = () => document.querySelector('[role="menu"], [role="dialog"]');
    fire(view.byLabel(label), 'click');
    expect(menu()).not.toBeNull();
    press('Escape', view.byLabel(label)!);
    expect(menu()).toBeNull();
    expect(h.state.selectEmail).not.toHaveBeenCalled();
    press('Escape');
    expect(h.state.selectEmail).toHaveBeenCalledExactlyOnceWith(null);
  });

  // Breaks: a menu entry stops doing what it says, or leaves the menu open.
  it('runs the chosen entry and closes', () => {
    const view = render(<Bar />);
    fire(view.byLabel('Select by state'), 'click');
    fire(view.all('[role="menuitem"]').find(item => item.textContent === 'Unread') ?? null, 'click');
    expect(handlers.onSelectBy).toHaveBeenCalledExactlyOnceWith('unread');
    fire(view.byLabel('More'), 'click');
    fire(view.all('[role="menuitem"]').find(item => item.textContent === 'Remove star') ?? null, 'click');
    expect(handlers.onBulkMarkStarred).toHaveBeenCalledExactlyOnceWith(false);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  // Breaks: a click outside, or in the text of the open mail (a page of its
  // own), leaves a menu hanging over the list, and no mail key works under it.
  it.each(['Select by state', 'More'])('a click elsewhere closes the "%s" menu', (label) => {
    const view = render(<Bar><p id="elsewhere">list</p></Bar>);
    fire(view.byLabel(label), 'click');
    fire(document.querySelector('[role="menu"]'), 'mousedown');
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    fire(document.getElementById('elsewhere'), 'mousedown');
    expect(document.querySelector('[role="menu"]')).toBeNull();
    fire(view.byLabel(label), 'click');
    clickInMailBody();
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });
});

describe('BulkActionBar icons', () => {
  // Breaks: a control whose only label is a picture has no name.
  it.each([
    ['with ticked mail', {}],
    ['in Trash', { isTrashView: true }],
    ['in Spam', { isSpamView: true, allSelectedAreRead: true }],
    ['with nothing ticked', { hasSelection: false, selectedCount: 0 }],
    ['with everything ticked', { selectedCount: 3 }],
  ])('every icon-only button has a name %s', (_name, props) => {
    const view = render(<Bar {...props} />);
    const nameless = view.all('button').filter(b => !b.textContent?.trim() && !b.getAttribute('aria-label'));
    expect(nameless).toEqual([]);
    expect(view.all('button[title]')).toEqual([]); // the slow native tooltip
  });

  // Breaks: the button says "Deselect all" while rows are still unticked.
  it('offers to deselect only when every conversation is ticked', () => {
    const view = render(<Bar selectedCount={2} />);
    expect(view.byLabel('Select all')).not.toBeNull();
    view.rerender(<Bar selectedCount={3} />);
    expect(view.byLabel('Deselect all')).not.toBeNull();
    view.rerender(<Bar selectedCount={0} totalCount={0} hasSelection={false} />);
    expect(view.byLabel('Select all')).not.toBeNull();
  });
});

describe('SnoozeDropdown', () => {
  // Breaks: Escape in its date field closes the email and leaves the menu open.
  it('closes itself on Escape, also from its own date field', () => {
    const onClose = vi.fn();
    const view = render(<Bar><SnoozeDropdown onBulkSnooze={vi.fn()} onClose={onClose} /></Bar>);
    fire(view.all('button').find(b => b.textContent === 'Pick date & time') ?? null, 'click');
    press('Escape', view.find('input[type="date"]')!);
    expect(onClose).toHaveBeenCalledOnce();
    expect(h.state.selectEmail).not.toHaveBeenCalled();
  });
});
