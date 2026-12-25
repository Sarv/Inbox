// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CompactThreadRow } from '../../../../../src/components/email-list/CompactThreadRow';
import { ThreadCard } from '../../../../../src/components/email-list/ThreadCard';
import type { ThreadRowProps } from '../../../../../src/components/email-list/types';
import { buildThreads } from '../../../../../src/utils/thread-utils';
import { emailRecord } from '../../../../helpers/email-fixtures';
import { act, cleanup, fire, render, settle, type Mounted } from '../../../../helpers/render';

/**
 * What the icon buttons of a list row are called, and what they offer in Trash.
 *
 * What breaks if this file goes red: a screen reader says only "button" for the
 * tick box, the star, Archive and Delete, the pointer finds no name on them, or
 * a row in Trash offers "Delete" for what cannot be undone.
 */
vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({ CategoryBadges: () => null, applyEmailCategories: vi.fn() }));

const actions = {
  onThreadClick: vi.fn(), onToggleSelection: vi.fn(), onToggleStar: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(),
  onToggleRead: vi.fn(), onSnooze: vi.fn(), onUnsnooze: vi.fn(),
};
const setSnoozeDropdownThreadId = vi.fn();
const props = (tags: string, more: Partial<ThreadRowProps> = {}): ThreadRowProps => ({
  thread: buildThreads([emailRecord({ id: 'm', threadId: 't', date: 100, tags })])[0]!,
  actions,
  uiState: { selectedEmailId: null, highlightedEmailId: null, selectedThreadIds: new Set<string>(), showImportanceMarkers: false, viewingSnoozed: false, countdownTick: 0 },
  hoverActions: { setHoveredThreadId: vi.fn(), setSnoozeDropdownThreadId },
  isHovered: true, showSnoozeDropdown: false, snippetLines: 0, ...more,
});
const names = (view: Mounted) => view.all('button').map((button) => button.getAttribute('aria-label'));

beforeEach(() => {
  vi.clearAllMocks();
  (window as unknown as Record<string, unknown>).electronAPI = {
    ai: { getCategoryDefinitions: async () => ({ success: true, data: [] }), getEmailCategoriesBatch: async () => ({ success: true, data: {} }) },
    labels: { list: async () => ({ success: true, data: [] }) },
  };
});
afterEach(() => { vi.useRealTimers(); cleanup(); delete (window as unknown as Record<string, unknown>).electronAPI; });

describe.each([['the wide row', CompactThreadRow], ['the card', ThreadCard]])('%s', (_name, Row) => {
  // Breaks: a button is announced as "button", and nobody knows which one deletes.
  it('names every button, by what it would do now', () => {
    const view = render(<Row {...props('|INBOX|')} />);
    expect(names(view).sort()).toEqual(['Archive', 'Categories', 'Delete', 'Mark as read', 'Select conversation', 'Snooze', 'Star']);
    view.rerender(<Row {...props('|INBOX|read|starred|')} />);
    expect(names(view)).toEqual(expect.arrayContaining(['Mark as unread', 'Unstar']));
  });

  // Breaks: a ticked row sounds like one that is not ticked.
  it('says whether the row is ticked', () => {
    const start = props('|INBOX|');
    const view = render(<Row {...start} />);
    const tick = () => view.byLabel('Select conversation')!;
    expect([tick().getAttribute('role'), tick().getAttribute('aria-checked')]).toEqual(['checkbox', 'false']);
    fire(tick(), 'click');
    expect(actions.onToggleSelection).toHaveBeenCalledWith('t', expect.anything());
    view.rerender(<Row {...start} uiState={{ ...start.uiState, selectedThreadIds: new Set(['t']) }} />);
    expect(tick().getAttribute('aria-checked')).toBe('true');
    // Only the tick box is one: the others are plain buttons.
    expect(view.all('[role="checkbox"]')).toHaveLength(1);
  });

  // Breaks: the pointer rests on a picture and nothing says what a click does.
  it('shows the name to the pointer at once', () => {
    vi.useFakeTimers();
    const view = render(<Row {...props('|INBOX|')} />);
    for (const name of ['Select conversation', 'Star', 'Archive', 'Delete', 'Mark as read', 'Snooze']) {
      const box = view.byLabel(name)!.parentElement!;
      act(() => { box.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); vi.advanceTimersByTime(40); });
      expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(name);
      act(() => { box.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })); });
    }
  });

  // Breaks: in Trash the row's bin says "Delete" and the mail is gone for good, and
  // there is no way back to the Inbox from the row.
  it('offers Restore and Delete forever in Trash', () => {
    const onRestore = vi.fn();
    const view = render(<Row {...props('|Trash|read|', { actions: { ...actions, onRestore } })} />);
    expect(names(view)).toEqual(expect.arrayContaining(['Restore from Trash', 'Delete forever']));
    expect(names(view)).not.toEqual(expect.arrayContaining(['Archive']));
    expect(names(view)).not.toEqual(expect.arrayContaining(['Delete']));
    fire(view.byLabel('Restore from Trash'), 'click');
    fire(view.byLabel('Delete forever'), 'click');
    expect([onRestore.mock.calls[0]![0], actions.onDelete.mock.calls[0]![0]]).toEqual(['m', 'm']);
    expect(actions.onThreadClick).not.toHaveBeenCalled();
  });

  // Breaks: a button opens the mail it was pressed on, or acts on nothing.
  it('does what it says, and does not open the mail', async () => {
    const start = props('|INBOX|');
    const view = render(<Row {...start} />);
    await settle();
    for (const name of ['Archive', 'Delete', 'Mark as read', 'Snooze']) fire(view.byLabel(name), 'click');
    expect(actions.onArchive).toHaveBeenCalledWith('m', expect.anything());
    expect(actions.onDelete).toHaveBeenCalledWith('m', expect.anything());
    expect(actions.onToggleRead).toHaveBeenCalledWith('m', false, expect.anything());
    expect(setSnoozeDropdownThreadId).toHaveBeenCalledWith('t');
    expect(actions.onThreadClick).not.toHaveBeenCalled();
    fire(view.byLabel('Star'), 'click');
    expect(actions.onToggleStar).toHaveBeenCalledWith('m', false, expect.anything());
    // Open: its button closes it, and says that it is open.
    view.rerender(<Row {...start} showSnoozeDropdown />);
    expect(view.byLabel('Snooze')!.getAttribute('aria-expanded')).toBe('true');
    fire(view.byLabel('Snooze'), 'click');
    expect(setSnoozeDropdownThreadId).toHaveBeenLastCalledWith(null);
    fire(document.body, 'keydown', { key: 'Escape' });
    expect(setSnoozeDropdownThreadId).toHaveBeenCalledTimes(3);
  });
});
