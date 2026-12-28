// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, cleanup, render } from '../../../helpers/render';

/**
 * Vertical split in a small window (DAY-2). What breaks if this file goes red: the
 * open mail gets what the list leaves of the window, which was a column of buttons
 * 8 pixels wide at the smallest size the app allows.
 *
 * No test page has a layout, so the widths are read from the stylesheet and the
 * class names from the real components. That they work together was seen in the app.
 */
vi.mock('../../../../src/components/SearchBar', () => ({ SearchBar: () => null }));
vi.mock('../../../../src/components/email-list/CategoryFilterBar', () => ({ CategoryFilterBar: () => null }));

const { setQuietElectronAPI } = await import('../../../helpers/mail-window');
const { BulkActionBar } = await import('../../../../src/components/email-list/BulkActionBar');
const { EmailList } = await import('../../../../src/components/email-list/EmailList');
const { FollowUpsList } = await import('../../../../src/components/FollowUpsList');
const { SplitView } = await import('../../../../src/components/SplitView');
const { useEmailStore } = await import('../../../../src/store/email-store');

const source = (path: string) => readFileSync(resolve(__dirname, '../../../../src', path), 'utf8');
const css = source('components/split-view.css');
/** The rules for a wide window, for a list that has given way, and for one too narrow for both. */
const [wide, smaller, narrow] = css.split('@container');
const rem = (text: string, pattern: RegExp): number => Number(pattern.exec(text)?.[1]);

const open = (id: string | null) => act(() => useEmailStore.setState({ selectedEmailId: id }));

beforeEach(() => {
  localStorage.clear();
  setQuietElectronAPI({});
  act(() => useEmailStore.setState({ viewMode: 'vertical', selectedEmailId: null }));
});
afterEach(cleanup);

describe('the vertical split', () => {
  it('says whether a mail is open, so a narrow window shows that or the list', () => {
    render(<SplitView list={<p>The list</p>} reader={<p>The mail</p>} />);
    const view = document.querySelector<HTMLElement>('.split-view')!;
    expect(view.dataset.reading).toBeUndefined();
    open('e1');
    expect(view.dataset.reading).toBe('true');
    open(null);
    expect(view.dataset.reading).toBeUndefined();
    expect(view.querySelector('.split-reader')!.textContent).toBe('The mail');
    expect(narrow).toContain('.split-view[data-reading] .split-list,\n  .split-view:not([data-reading]) .split-reader { display: none; }');
  });

  it.each([['the mail list', <EmailList key="l" />], ['the follow-ups', <FollowUpsList key="f" />]])('gives %s the width that can shrink', (_what, list) => {
    render(<SplitView list={list} reader={null} />);
    const pane = document.querySelector('.split-view')!.firstElementChild!;
    expect(pane.classList.contains('split-list')).toBe(true);
    expect([...pane.classList].filter((name) => name.startsWith('w-'))).toEqual([]);
  });

  // Breaks: "1 selected" is cut off in the middle, or the bar gets a second line and
  // the rows move away under the mouse.
  it('leaves the number of ticked rows room as soon as the list gives way', () => {
    expect(rem(smaller, /^ split-view \(42.5rem <= width < ([\d.]+)rem\)/)).toBe(
      rem(wide, /\.split-list \{ width: ([\d.]+)rem/) + rem(wide, /\.split-reader \{[^}]*min-width: ([\d.]+)rem/));
    expect(smaller).toContain('.split-list .bulk-count-word {');
    render(<BulkActionBar {...({ selectedCount: 12, totalCount: 20, hasSelection: true } as ComponentProps<typeof BulkActionBar>)} />);
    const word = document.querySelector('.bulk-count-word')!;
    expect(word.textContent).toBe(' selected');
    expect(word.parentElement!.textContent).toBe('12 selected');
  });

  it('changes to one pane exactly where the two no longer fit', () => {
    const list = rem(wide, /\.split-list \{[^}]*min-width: ([\d.]+)rem/);
    const reader = rem(wide, /\.split-reader \{[^}]*min-width: ([\d.]+)rem/);
    expect(rem(narrow, /^ split-view \(width < ([\d.]+)rem\)/)).toBe(list + reader);
    expect(rem(smaller, /^ split-view \(([\d.]+)rem <= width/)).toBe(list + reader);
    // 20rem for the mail beside the rail of the extension panels (w-10) ...
    expect(source('components/extensions/MailDetailWithPanels.tsx')).toContain('"w-10 shrink-0');
    expect(reader - 2.5).toBeGreaterThanOrEqual(20);
    // ... and room in the list for its search box and the space around it.
    expect(source('components/SearchBar.tsx')).toContain('min-w-[16rem]');
    expect(list).toBeGreaterThan(16 + 2);
  });
});
