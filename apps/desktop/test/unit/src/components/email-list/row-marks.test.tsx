// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CompactThreadRow } from '../../../../../src/components/email-list/CompactThreadRow';
import { ThreadCard } from '../../../../../src/components/email-list/ThreadCard';
import type { ThreadRowProps } from '../../../../../src/components/email-list/types';
import { buildThreads } from '../../../../../src/utils/thread-utils';
import { emailRecord } from '../../../../helpers/email-fixtures';
import { cleanup, fire, render, settle } from '../../../../helpers/render';

/**
 * What a row of the list says about its mail besides who and what: its date, the
 * mark of the spam filter, its category. In both kinds of row, since a list has
 * one without a split view and the other in one.
 */
const NOW = new Date(2026, 11, 24, 15, 0);
const at = (...date: [number, number, number, number, number]) => Math.floor(new Date(...date).getTime() / 1000);
const setEmailCategory = vi.fn(async () => ({ success: true }));

const row = (messages: Partial<Parameters<typeof emailRecord>[0]>[], more: Partial<ThreadRowProps> = {}): ThreadRowProps => ({
  thread: buildThreads(messages.map((message, i) => emailRecord({ id: `m${i}`, threadId: 't', date: at(2026, 11, 24, 9, 5), tags: '|INBOX|read|', ...message })))[0]!,
  actions: {
    onThreadClick: vi.fn(), onToggleSelection: vi.fn(), onToggleStar: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(),
    onToggleRead: vi.fn(), onSnooze: vi.fn(), onUnsnooze: vi.fn(),
  },
  uiState: { selectedEmailId: null, highlightedEmailId: null, selectedThreadIds: new Set<string>(), showImportanceMarkers: false, viewingSnoozed: false, countdownTick: 0 },
  hoverActions: { setHoveredThreadId: vi.fn(), setSnoozeDropdownThreadId: vi.fn() },
  isHovered: false, showSnoozeDropdown: false, snippetLines: 0, ...more,
});
const tooltip = () => document.querySelector('[role="tooltip"]')?.textContent;
const point = (element: Element | null | undefined) => act(() => { element!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); vi.advanceTimersByTime(40); });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  setEmailCategory.mockClear();
  (window as unknown as Record<string, unknown>).electronAPI = { ai: {
    getCategoryDefinitions: async () => ({ success: true, data: [{ slug: 'invoice', name: 'Invoices', icon: 'Receipt', color: 'blue', isEnabled: true }] }),
    getEmailCategoriesBatch: async () => ({ success: true, data: {} }),
    setEmailCategory,
  } };
});
afterEach(() => { cleanup(); vi.useRealTimers(); delete (window as unknown as Record<string, unknown>).electronAPI; });

describe.each([['the wide row', CompactThreadRow], ['the card', ThreadCard]] as const)('%s', (_name, Row) => {
  // THE regression (LT-137): in the split views a mail of 1 December said "5:44 PM", like one of today.
  it.each([
    ['today', at(2026, 11, 24, 9, 5), '9:05 AM'],
    ['yesterday', at(2026, 11, 23, 23, 59), 'Dec 23'],
    ['earlier this year', at(2026, 11, 1, 17, 44), 'Dec 1'],
    ['another year', at(2025, 11, 24, 9, 5), 'Dec 24, 2025'],
  ])('dates mail of %s', (_when, date, shown) => {
    const view = render(<Row {...row([{ date }])} />);
    expect(view.all('div').filter((el) => el.textContent === shown && el.children.length === 0)).toHaveLength(1);
  });

  // THE regression (LT-078): mail the filter marked after the user had starred it looked like any other.
  it('marks suspected spam that stays where it is', () => {
    // The mark stays while the pointer is on the row, or nobody could point at it.
    const view = render(<Row {...row([{ tags: '|INBOX|spam|starred|' }], { isHovered: true })} />);
    point(view.byLabel('Suspected spam')?.parentElement);
    expect(tooltip()).toBe('Suspected spam. Open the mail to see why.');
    // Nor may the row's buttons, drawn at its other end, lie over it.
    expect(view.byLabel('Archive')!.closest('.relative')!.contains(view.byLabel('Suspected spam')!)).toBe(false);
  });

  // Breaks: the mark stands on ordinary mail, on mail the user has cleared, or on every row of Spam.
  it.each([
    ['ordinary mail', { tags: '|INBOX|' }],
    ['mail the user called "Not spam"', { tags: '|INBOX|spam|', spamUserVerdict: 'ham' as const }],
    ['mail in Spam', { tags: '|Spam|spam|' }],
    ['deleted mail', { tags: '|Trash|spam|' }],
  ])('does not mark %s', (_what, message) => {
    expect(render(<Row {...row([message])} />).byLabel('Suspected spam')).toBeNull();
  });

  // THE regression (LT-041): a category given with the row's button was stored on the user's own reply,
  // and the conversation was not in that category's tab.
  it('gives a category to the newest mail received', async () => {
    vi.useRealTimers();
    const view = render(<Row {...row([{ id: 'received', date: 100 }, { id: 'reply', date: 200, tags: '|Sent|read|' }], { isHovered: true })} />);
    fire(view.byLabel('Categories'), 'click');
    await settle();
    const box = [...document.querySelectorAll('[aria-label="Assign categories"] button, [aria-label="Assign categories"] input')]
      .find((el) => (el.closest('label') ?? el).textContent?.includes('Invoices')) ?? null;
    fire(box, 'click');
    const save = [...document.querySelectorAll('[aria-label="Assign categories"] button')].find((el) => /apply|save|done/i.test(el.textContent ?? ''));
    if (save) fire(save, 'click');
    await settle();
    expect(setEmailCategory).toHaveBeenCalledExactlyOnceWith('received', 'invoice', true, undefined);
  });
});

// THE regression (LT-050): the names of the row's buttons were drawn at x = 2000 in a window 1200 wide:
// a parent moved by a transform is what "position: fixed" counts from.
it('names the row buttons outside the row, whose parent cannot move them', () => {
  const view = render(<CompactThreadRow {...row([{}], { isHovered: true })} />);
  point(view.byLabel('Archive')?.parentElement);
  const shown = document.querySelector('[role="tooltip"]')!;
  expect(shown.textContent).toContain('Archive');
  expect(shown.parentElement).toBe(document.body);
  // Nor is the group itself moved that way: a menu opened in it would be, too.
  expect(view.byLabel('Archive')!.closest('.z-10')!.className).not.toMatch(/translate/);
});

// THE regression (LT-081): the preview shone through between the buttons of the row.
it('puts the row buttons on a solid ground that fades into the text', () => {
  const view = render(<CompactThreadRow {...row([{}], { isHovered: true })} />);
  const group = view.byLabel('Archive')!.closest('.z-10')!.className;
  expect(group).toMatch(/(^| )bg-accent( |$)/);
  expect(group).toContain('before:bg-gradient-to-l');
});
