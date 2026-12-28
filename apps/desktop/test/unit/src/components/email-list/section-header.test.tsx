// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CompactThreadRow } from '../../../../../src/components/email-list/CompactThreadRow';
import { SectionHeader } from '../../../../../src/components/email-list/SectionHeader';
import { ThreadCard } from '../../../../../src/components/email-list/ThreadCard';
import type { SectionHeaderProps, ThreadRowProps } from '../../../../../src/components/email-list/types';
import { buildThreads } from '../../../../../src/utils/thread-utils';
import { emailRecord } from '../../../../helpers/email-fixtures';
import { act, cleanup, fire, render } from '../../../../helpers/render';

/**
 * The header of an Inbox section, with the count and the ⋮ menu.
 *
 * What breaks if this file goes red: a click on the count or on ⋮ deletes the
 * mail that has scrolled under the header.
 */
vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({ CategoryBadges: () => null, applyEmailCategories: vi.fn() }));
vi.mock('../../../../../src/components/CategoryMenu', () => ({ CategoryMenu: () => null }));
afterEach(cleanup);

const row = {
  thread: buildThreads([emailRecord({ id: 'm', threadId: 't', tags: '|INBOX|' })])[0]!,
  actions: {}, uiState: { selectedThreadIds: new Set<string>() }, hoverActions: {}, isHovered: true, showSnoozeDropdown: false, snippetLines: 0,
} as unknown as ThreadRowProps;
const layer = (element: Element) => Number(/\bz-(\d+)\b/.exec(element.className)![1]);

const header = (over: Partial<SectionHeaderProps> = {}) => {
  const props = { sectionId: 's', label: 'Unread', count: 5, totalInSection: 5, dbTotal: 12, pageSize: 5, isCollapsed: false, showMenu: true,
    onToggleCollapse: vi.fn(), onSetSectionMenuId: vi.fn(), onOpenFullPage: vi.fn(), onSetMaxItems: vi.fn(), onToggleHideWhenEmpty: vi.fn(), onManageSettings: vi.fn(), ...over };
  return { props, view: render(<SectionHeader {...(props as unknown as SectionHeaderProps)} />) };
};
const button = (text: string) => [...document.querySelectorAll<HTMLElement>('button')].find((el) => el.textContent?.trim() === text)!;

// THE regression (R-14): both were on one layer, and the later one, the row's, won.
it.each([['a wide row', CompactThreadRow], ['a card', ThreadCard]])('lies over the hover buttons of %s that scrolls under it', (_name, Row) => {
  const view = render(<Row {...row} />);
  const actions = view.find('svg.lucide-archive')!.closest('[class*="z-"]')!;
  for (const showMenu of [false, true]) {
    const top = header({ showMenu }).view.find('.sticky')!;
    expect(layer(top)).toBeGreaterThan(layer(actions));
  }
});

// Breaks (MAIL-04): k scrolls the next mail up under the header, or j down under the bar with the page
// numbers of a long list, and the reader steps through mail nobody can see. Both are at most 48 px high;
// a row that is scrolled to keeps that free above and below it.
it.each([['a wide row', CompactThreadRow], ['a card', ThreadCard]])('does not lie over %s that a key scrolls to, nor does the page bar', (_name, Row) => {
  const scrolledTo = render(<Row {...row} />).find('[data-thread-id="t"]')!;
  expect(scrolledTo.classList.contains('scroll-my-12')).toBe(true);
});

// THE regression (LT-082): around a tooltip, which is an inline box, a plain block adds the room of a
// text line below it, and the three dots stood 3 px above the count beside them.
it('puts no plain block around the three dots', () => {
  const { view } = header({ showMenu: false });
  expect(view.byLabel('Section options')!.closest('.relative')!.classList.contains('flex')).toBe(true);
});

describe('the ⋮ menu', () => {
  // Breaks: the menu is cut off below, or stays open after a choice or a click elsewhere.
  it('is drawn over the page, and a click elsewhere closes it', () => {
    const { props } = header();
    expect(document.querySelector('[role="dialog"]')!.parentElement).toBe(document.body);
    act(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    expect(props.onSetSectionMenuId).toHaveBeenCalledExactlyOnceWith(null);
  });

  it.each([
    ['Show more messages', 'onOpenFullPage', []],
    ['10 items', 'onSetMaxItems', [10]],
    ['Hide section when empty', 'onToggleHideWhenEmpty', []],
    ['Manage Inbox settings', 'onManageSettings', []],
  ] as const)('does "%s" and closes', (text, handler, args) => {
    const { props } = header();
    fire(button(text), 'click');
    expect(props[handler]).toHaveBeenCalledExactlyOnceWith(...args);
    expect(props.onSetSectionMenuId).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('opens and closes with its button', () => {
    const { props, view } = header({ showMenu: false });
    fire(view.byLabel('Section options'), 'click');
    expect(props.onSetSectionMenuId).toHaveBeenLastCalledWith('s');
    cleanup();
    const open = header();
    fire(open.view.byLabel('Section options'), 'click');
    expect(open.props.onSetSectionMenuId).toHaveBeenLastCalledWith(null);
  });
});

// Breaks: a screen reader says "button" for the arrow, and nobody can tell which section it opens or whether it is open.
it.each([[false, 'Collapse Unread'], [true, 'Expand Unread']])('the arrow says what it does and to which section (folded: %s)', async (isCollapsed, name) => {
  const { view, props } = header({ isCollapsed, showMenu: false });
  const arrow = view.byLabel(name)!;
  expect(arrow.getAttribute('aria-expanded')).toBe(String(!isCollapsed));
  fire(arrow, 'click');
  expect(props.onToggleCollapse).toHaveBeenCalledExactlyOnceWith('s');
  vi.useFakeTimers();
  try {
    act(() => { arrow.parentElement!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); vi.advanceTimersByTime(60); });
    expect(document.body.textContent).toContain(name.split(' ')[0]);
  } finally { vi.useRealTimers(); }
});
