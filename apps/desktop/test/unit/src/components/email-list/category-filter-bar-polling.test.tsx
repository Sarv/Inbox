// @vitest-environment happy-dom
// When the category pills count the mail. Each count reads the whole mailbox.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CategoryFilterBar } from '../../../../../src/components/email-list/CategoryFilterBar';
import { act, cleanup, fire, render, type Mounted } from '../../../../helpers/render';

const store = vi.hoisted(() => ({} as Record<string, any>));
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign((select: (state: typeof store) => unknown) => select(store), { getState: () => store }),
}));

const api = {
  ai: { getCategoryDefinitions: vi.fn(), getCategoryCounts: vi.fn() },
  accounts: { unifiedCategoryCounts: vi.fn() },
};
let hidden = false;
const setHidden = async (value: boolean) => {
  hidden = value;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
};
const pass = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  Object.assign(store, { activeAccountId: 'a', selectedFolderId: 'f-inbox', selectedVirtualFolder: null, viewingAICategory: null, aiCategoryCountsLastUpdate: 0, accounts: [] });
  api.ai.getCategoryDefinitions.mockReset().mockResolvedValue({ success: true, data: [
    { slug: 'finance', name: 'Finance', icon: 'x', color: 'blue', isEnabled: true }, { slug: 'off', name: 'Off', icon: 'x', color: 'blue', isEnabled: false },
  ] });
  api.ai.getCategoryCounts.mockReset().mockResolvedValue({ success: true, data: { finance: 7 } });
  api.accounts.unifiedCategoryCounts.mockReset().mockResolvedValue({ success: true, data: { finance: 9 } });
  window.electronAPI = api as unknown as typeof window.electronAPI;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the bar itself', () => {
  // THE regression (LT-080): every time a mail was closed the bar came back empty and filled in a moment
  // later: the list jumped 51 px down, and its restored place was off at the end of a list.
  it('has its pills from the first paint when it comes back', async () => {
    render(<CategoryFilterBar />);
    await pass(0);
    cleanup();
    api.ai.getCategoryDefinitions.mockReturnValue(new Promise(() => {}));
    const again = render(<CategoryFilterBar />);
    expect(again.all('button').map((pill) => pill.textContent)).toEqual(['All', 'Finance']);
  });

  // Breaks: categories that cannot be read are shown as none, and the bar is gone.
  it('keeps its pills when they cannot be read again', async () => {
    api.ai.getCategoryDefinitions.mockRejectedValue(new Error('no'));
    const view = render(<CategoryFilterBar />);
    await pass(0);
    expect(view.container.textContent).toContain('Finance');
  });

  // Breaks: a category added, renamed or switched off in Settings is not on the bar until a restart.
  it('shows a change to the categories', async () => {
    const view = render(<CategoryFilterBar />);
    await pass(0);
    api.ai.getCategoryDefinitions.mockResolvedValue({ success: true, data: [
      { slug: 'finance', name: 'Money', icon: 'x', color: 'blue', isEnabled: true }, { slug: 'off', name: 'Off', icon: 'x', color: 'blue', isEnabled: true },
    ] });
    store.aiCategoryCountsLastUpdate = 1;
    view.rerender(<CategoryFilterBar />);
    await pass(0);
    expect(view.all('button').map((pill) => pill.textContent)).toEqual(['All', 'Money7', 'Off']);
  });

  // THE regression (LT-079): with more categories than fit there was a scroll bar for good, and the last
  // pill was cut off with nothing to say there is more.
  it('shows an arrow at the side where there is more, and goes there', async () => {
    const view = render(<CategoryFilterBar />);
    await pass(0);
    const strip = view.find('.overflow-x-auto')! as HTMLElement;
    expect(strip.className).toContain('[scrollbar-width:none]');
    expect([view.byLabel('Earlier categories'), view.byLabel('More categories')]).toEqual([null, null]);
    const size = (clientWidth: number, scrollWidth: number) => {
      Object.defineProperty(strip, 'clientWidth', { configurable: true, value: clientWidth });
      Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: scrollWidth });
      act(() => { window.dispatchEvent(new Event('resize')); });
    };
    size(888, 924);
    expect(view.byLabel('Earlier categories')).toBeNull();
    fire(view.byLabel('More categories'), 'click');
    expect(strip.scrollLeft).toBeGreaterThan(36);
    strip.scrollLeft = 36; // as far as it goes
    act(() => { strip.dispatchEvent(new Event('scroll')); });
    expect(view.byLabel('More categories')).toBeNull();
    fire(view.byLabel('Earlier categories'), 'click');
    expect(strip.scrollLeft).toBeLessThan(36);
    size(1000, 924);
    strip.scrollLeft = 0;
    act(() => { strip.dispatchEvent(new Event('scroll')); });
    expect([view.byLabel('Earlier categories'), view.byLabel('More categories')]).toEqual([null, null]);
  });
});

describe('the category pills', () => {
  // Breaks: an app left open in the background keeps reading the whole mailbox
  // every 30 seconds, all day.
  it('count nothing while the window is hidden, and catch up when it is shown', async () => {
    const view = render(<CategoryFilterBar />);
    await pass(0);
    expect(view.container.textContent).toContain('Finance7');
    expect(view.container.textContent).not.toContain('Off');
    expect(api.ai.getCategoryCounts).toHaveBeenCalledExactlyOnceWith('f-inbox');
    await pass(30_000);
    expect(api.ai.getCategoryCounts).toHaveBeenCalledTimes(2);

    await setHidden(true);
    await pass(10 * 60_000);
    expect(api.ai.getCategoryCounts).toHaveBeenCalledTimes(2);
    api.ai.getCategoryCounts.mockResolvedValue({ success: true, data: { finance: 8 } });
    await setHidden(false);
    expect(api.ai.getCategoryCounts).toHaveBeenCalledTimes(3);
    expect(view.container.textContent).toContain('Finance8');
  });

  // Breaks: switching windows back and forth counts each time; an unmounted bar
  // goes on counting.
  it('do not count again after a glance away, or once the bar is gone', async () => {
    const view = render(<CategoryFilterBar />);
    await pass(0);
    await setHidden(true);
    await setHidden(false);
    expect(api.ai.getCategoryCounts).toHaveBeenCalledTimes(1);
    view.unmount();
    await pass(60_000);
    await setHidden(false);
    expect(api.ai.getCategoryCounts).toHaveBeenCalledTimes(1);
  });

  // Breaks: a count changed while the window was hidden stays old until the next tick.
  it('catch up on a change that came while hidden', async () => {
    hidden = true;
    render(<CategoryFilterBar />);
    await pass(0);
    expect(api.ai.getCategoryCounts).not.toHaveBeenCalled();
    await setHidden(false);
    expect(api.ai.getCategoryCounts).toHaveBeenCalledTimes(1);
  });

  // THE regression (S7-24): behind the first-run setup, with no account, each of
  // these asked main every 30 seconds and wrote an error into the log each time.
  it('ask for nothing before there is an account, and at once when there is one', async () => {
    Object.assign(store, { activeAccountId: null, selectedFolderId: null });
    const view = render(<CategoryFilterBar />);
    await pass(5 * 60_000);
    await setHidden(true);
    await setHidden(false);
    expect(api.ai.getCategoryDefinitions).not.toHaveBeenCalled();
    expect(api.ai.getCategoryCounts).not.toHaveBeenCalled();
    Object.assign(store, { activeAccountId: 'a', selectedFolderId: 'f-inbox' });
    view.rerender(<CategoryFilterBar />);
    await pass(0);
    expect(view.container.textContent).toContain('Finance7');
  });

  it('add up the accounts shown in All Inboxes', async () => {
    Object.assign(store, { selectedVirtualFolder: 'virtual-unified', accounts: [{ id: 'a' }, { id: 'b', includeInUnified: false }] });
    const view = render(<CategoryFilterBar />);
    await pass(0);
    expect(api.accounts.unifiedCategoryCounts).toHaveBeenCalledExactlyOnceWith(['a']);
    expect(view.container.textContent).toContain('Finance9');
  });

  // Breaks: one failed read empties the bar.
  it('keep the last numbers when counting fails', async () => {
    const view = render(<CategoryFilterBar />);
    await pass(0);
    api.ai.getCategoryCounts.mockRejectedValue(new Error('busy'));
    await pass(30_000);
    expect(view.container.textContent).toContain('Finance7');
  });
});

describe('the numbers on the pills belong to one inbox', () => {
  const INBOX = { selectedFolderId: 'f-inbox', selectedVirtualFolder: null, activeAccountId: 'a', folders: [{ id: 'f-inbox', path: 'INBOX' }] };
  const ALL = { selectedFolderId: null, selectedVirtualFolder: 'virtual-unified', accounts: [{ id: 'a' }, { id: 'b' }] };
  /** Go to another view: what the bar shows before anything was counted there. */
  const go = async (view: Mounted, to: Record<string, unknown>) => {
    Object.assign(store, to);
    view.rerender(<CategoryFilterBar />);
    const meanwhile = view.container.textContent;
    await pass(0);
    return meanwhile;
  };

  // Breaks: All Inboxes shows the numbers of one account's Inbox, or the other
  // way round, until the next count half a minute later.
  it('are never shown on the other one, not even until it is counted', async () => {
    Object.assign(store, INBOX);
    const view = render(<CategoryFilterBar />);
    await pass(0);
    expect(view.container.textContent).toContain('Finance7');
    expect(await go(view, ALL)).not.toMatch(/Finance\d/);
    expect(view.container.textContent).toContain('Finance9');
    // An account left out of All Inboxes: another set of mail.
    api.accounts.unifiedCategoryCounts.mockResolvedValue({ success: true, data: { finance: 4 } });
    expect(await go(view, { accounts: [{ id: 'a' }, { id: 'b', includeInUnified: false }] })).not.toMatch(/Finance\d/);
    expect(api.accounts.unifiedCategoryCounts).toHaveBeenLastCalledWith(['a']);
    expect(view.container.textContent).toContain('Finance4');
    // Inbox of another account, with a folder of the same id.
    await go(view, INBOX);
    api.ai.getCategoryCounts.mockResolvedValue({ success: true, data: { finance: 2 } });
    expect(await go(view, { activeAccountId: 'b' })).not.toMatch(/Finance\d/);
    expect(view.container.textContent).toContain('Finance2');
  });

  // Breaks: a slow count of the inbox the user left is written over this one's.
  it('are not written by a count that comes after the user left', async () => {
    Object.assign(store, INBOX);
    let late!: (answer: unknown) => void;
    api.ai.getCategoryCounts.mockImplementation(() => new Promise((done) => { late = done; }));
    const view = render(<CategoryFilterBar />);
    await pass(0);
    await go(view, ALL);
    await act(async () => { late({ success: true, data: { finance: 7 } }); });
    expect(view.container.textContent).toContain('Finance9');
  });
});

describe('the "All" pill', () => {
  // Breaks: in All Inboxes the rows of the category stay on screen under "All",
  // or the inbox of one account opens instead.
  it('opens the whole of All Inboxes again', async () => {
    const calls: string[] = [];
    Object.assign(store, {
      selectedFolderId: null, selectedVirtualFolder: 'virtual-unified', viewingAICategory: 'finance', searchQuery: '',
      selectFolder: () => calls.push('folder'), selectUnifiedInbox: () => calls.push('all inboxes'), clearAICategoryView: () => calls.push('category off'),
    });
    const view = render(<CategoryFilterBar />);
    await pass(0);
    fire([...view.container.querySelectorAll('button')].find((pill) => pill.textContent === 'All')!, 'click');
    // In this order: opening the view first is what drops the category's rows.
    expect(calls).toEqual(['all inboxes', 'category off']);
  });
});
