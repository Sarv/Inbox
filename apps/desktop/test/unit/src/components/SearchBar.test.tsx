// @vitest-environment happy-dom
import { useState, type FormEvent } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SearchBar } from '../../../../src/components/SearchBar';
import { useEmailStore } from '../../../../src/store/email-store';
import { setQuietElectronAPI } from '../../../helpers/mail-window';
import { act, cleanup, render, typeInto } from '../../../helpers/render';

/**
 * The keys that lead from the search box to its results.
 *
 * What breaks if this file goes red (MAIL-08): after Enter the box keeps the
 * focus, the j that should go down the results is typed into the search, and the
 * results change under the user's hands.
 */
const searched = vi.fn();
function Box() {
  const [text, setText] = useState('');
  const onSearch = (event: FormEvent) => { event.preventDefault(); searched(text); };
  return <SearchBar placeholder="Search" localSearchQuery={text} setLocalSearchQuery={setText} onSearch={onSearch} onClear={vi.fn()} showClearButton={false}
    searchFocused={false} setSearchFocused={vi.fn()} showAdvancedSearch={false} setShowAdvancedSearch={vi.fn()} getSearchContext={() => null}
    search={vi.fn()} viewMode="vertical" initialQuery={text} />;
}
const box = () => document.querySelector<HTMLInputElement>('input[placeholder="Search"]')!;
/** Answers whether the key was left to the browser. */
const press = (key: string, init: KeyboardEventInit = {}) => {
  let left = true;
  act(() => { left = box().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })); });
  return left;
};
const isInBox = () => document.activeElement === box();

beforeEach(() => {
  localStorage.clear();
  searched.mockClear();
  useEmailStore.setState({ searchQuery: '' });
  setQuietElectronAPI({});
  render(<Box />);
  act(() => box().focus());
  typeInto(box(), 'office');
});
afterEach(cleanup);

describe('the search box', () => {
  it('starts the search with Enter, once, and gives the keys to the results', () => {
    expect(press('Enter')).toBe(false);
    expect(searched).toHaveBeenCalledExactlyOnceWith('office');
    expect(isInBox()).toBe(false);
  });

  // Breaks: the down arrow, which goes into the results everywhere else, does nothing.
  it('gives the keys to the results with the down arrow, without a new search', () => {
    useEmailStore.setState({ searchQuery: 'office' });
    expect(press('ArrowDown')).toBe(false);
    expect(searched).not.toHaveBeenCalled();
    expect(isInBox()).toBe(false);
  });

  // Breaks: the box says "office" over the results of the last search, and the
  // next d deletes one of those.
  it('searches with the down arrow for text that was not searched for yet', () => {
    useEmailStore.setState({ searchQuery: 'delivery' });
    expect(press('ArrowDown')).toBe(false);
    expect(searched).toHaveBeenCalledExactlyOnceWith('office');
    expect(isInBox()).toBe(false);
  });

  // Breaks: the Enter that ends a word in a Japanese, Chinese or Korean keyboard starts a search for half a word.
  it('keeps the keys of an input method, and every other key', () => {
    for (const key of ['Enter', 'ArrowDown']) expect(press(key, { isComposing: true })).toBe(true);
    for (const key of ['j', 'ArrowLeft', 'ArrowUp', 'Home']) expect(press(key)).toBe(true);
    expect(searched).not.toHaveBeenCalled();
    expect(isInBox()).toBe(true);
  });
});
