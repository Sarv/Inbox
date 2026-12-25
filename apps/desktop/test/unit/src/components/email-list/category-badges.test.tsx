// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';

import {
  applyEmailCategories, CategoryBadges, clearCategoryBadgeCache, getCachedCategorySlugs, keepCategoryDefs, useCategoryName,
} from '../../../../../src/components/email-list/CategoryBadges';
import { act, cleanup, render, settle } from '../../../../helpers/render';

// The category pills on a message. What breaks if this goes red: a pill shows the app's
// internal name ("travel_plans") instead of the one the user gave the category.

const def = (slug: string, name: string, isEnabled = true) => ({ slug, name, description: null, prompt: '', icon: 'Plane', color: 'blue', sortOrder: 1, isSystem: false, isEnabled });

afterEach(() => { cleanup(); clearCategoryBadgeCache(); });

it('shows names, also for a category that was switched off or belongs to another account', async () => {
  window.electronAPI = { ai: {
    getCategoryDefinitions: vi.fn(async () => ({ success: true, data: [def('work', 'Work'), def('travel_plans', 'My trips', false), def('category_1a2b3c4d', 'यात्रा')] })),
    getEmailCategoriesBatch: vi.fn(async () => ({ success: true, data: { e1: ['work', 'travel_plans', 'category_1a2b3c4d', 'big_deals', 'category_99999999'] } })),
  } } as unknown as typeof window.electronAPI;
  const view = render(<CategoryBadges emailId="e1" />);
  await settle();
  await new Promise((resolve) => setTimeout(resolve, 60)); // the batch waits 50 ms for more rows
  await settle();
  expect(view.all('[title]').map((pill) => pill.textContent)).toEqual(['Work', 'My trips', 'यात्रा', 'Big deals', 'Category']);
  // A category that is off still does not count as one (filters, remote images).
  expect(getCachedCategorySlugs()).toEqual(['work', 'category_1a2b3c4d']);
  applyEmailCategories('e1', []);
});

/** The answer the window waits 50 ms for, so one question carries every row. */
const answered = async () => { await settle(); await new Promise((resolve) => setTimeout(resolve, 60)); await settle(); };

// Breaks: a category that came or went in another mail app stays on the row until the list is opened again.
it('asks again for the pills on screen when the categories changed, and keeps them when no answer comes', async () => {
  let stored: Record<string, string[]> = { e1: ['work'], e2: ['work'] };
  const ask = vi.fn(async () => ({ success: true, data: stored }) as { success: boolean; data?: Record<string, string[]> });
  window.electronAPI = { ai: {
    getCategoryDefinitions: vi.fn(async () => ({ success: true, data: [def('work', 'Work'), def('important', 'Important')] })),
    getEmailCategoriesBatch: ask,
  } } as unknown as typeof window.electronAPI;
  const view = render(<><CategoryBadges emailId="e1" /><CategoryBadges emailId="e2" /></>);
  await answered();
  const pills = () => view.all('[title]').map((pill) => pill.textContent);
  expect(pills()).toEqual(['Work', 'Work']);

  stored = { e1: ['work', 'important'], e2: [] };
  clearCategoryBadgeCache();
  expect(pills()).toEqual(['Work', 'Work']); // never blank while it is asked
  await answered();
  expect(ask).toHaveBeenCalledTimes(2); // one question for the whole list
  expect(ask.mock.lastCall).toEqual([['e1', 'e2']]);
  expect(pills()).toEqual(['Work', 'Important']);

  ask.mockRejectedValue(new Error('the window is starting again'));
  vi.useFakeTimers();
  try {
    clearCategoryBadgeCache();
    await vi.advanceTimersByTimeAsync(5_000); // every retry failed
  } finally {
    vi.useRealTimers();
  }
  await settle();
  expect(ask).toHaveBeenCalledTimes(6);
  expect(pills()).toEqual(['Work', 'Important']);
});

// THE regression (LT-075): the page of a category named 旅行 was titled "Category 7739f22d", and that
// of "Invoices" was titled "Invoice": both made from the slug.
it('names a category as the user did, once its definitions are read, and follows a new name', async () => {
  let answer: (value: unknown) => void = () => {};
  window.electronAPI = { ai: { getCategoryDefinitions: vi.fn(() => new Promise((resolve) => { answer = resolve; })) } } as unknown as typeof window.electronAPI;
  const Title = ({ slug }: { slug: string | null }) => <h1>{useCategoryName(slug) ?? 'none'}</h1>;
  const view = render(<Title slug="category_7739f22d" />);
  expect(view.container.textContent).toBe('Category');
  await settle();
  await act(async () => { answer({ success: true, data: [def('category_7739f22d', '旅行'), def('invoice', 'Invoices')] }); });
  expect(view.container.textContent).toBe('旅行');
  view.rerender(<Title slug="invoice" />);
  expect(view.container.textContent).toBe('Invoices');
  act(() => keepCategoryDefs([def('invoice', 'Bills')]));
  expect(view.container.textContent).toBe('Bills');
  view.rerender(<Title slug={null} />);
  expect(view.container.textContent).toBe('none');
});

// Breaks: two long names push the subject out of a row, or are cut in a list with room for them.
it('cuts the names, never the icons, only where they have to give way', async () => {
  window.electronAPI = { ai: {
    getCategoryDefinitions: vi.fn(async () => ({ success: true, data: [def('work', 'Work')] })),
    getEmailCategoriesBatch: vi.fn(async () => ({ success: true, data: { e1: ['work'] } })),
  } } as unknown as typeof window.electronAPI;
  const view = render(<><CategoryBadges emailId="e1" /><CategoryBadges emailId="e1" givesWay /></>);
  await answered();
  const [whole, cut] = view.all('[title]');
  expect(view.all('[title] svg').every((icon) => icon.classList.contains('shrink-0'))).toBe(true);
  expect([whole!.parentElement!.classList.contains('shrink-0'), whole!.querySelector('.truncate')]).toEqual([true, null]);
  expect([cut!.parentElement!.classList.contains('min-w-6'), cut!.classList.contains('min-w-6'), cut!.querySelector('.truncate')!.textContent]).toEqual([true, true, 'Work']);
  expect(cut!.getAttribute('title')).toBe('Work');
  // Four icons in a narrow row stood on top of the time.
  expect([whole!, cut!].map((pill) => pill.parentElement!.classList.contains('overflow-hidden'))).toEqual([false, true]);
});
