// @vitest-environment happy-dom
import type { FilterRule } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cleanup, fire, render, settle, act, typeInto, type Mounted } from '../../../../helpers/render';

// Whose filters the Filters page shows and saves. Each account has its own, and
// "All Inboxes" offers "Filter messages like this" on mail of every account.
vi.mock('../../../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  return { useEmailStore: create(() => ({})) };
});
vi.mock('../../../../../src/components/settings/BlockedSendersPanel', () => ({ BlockedSendersPanel: () => null }));

const { FiltersTab } = await import('../../../../../src/components/settings/FiltersTab');
const { useEmailStore } = await import('../../../../../src/store/email-store');
const { accountLabels } = await import('../../../../../src/utils/account-labels');
const { consumePendingFilterDraft, filterDraftFromSender, setPendingFilterDraft } = await import('../../../../../src/utils/filter-draft-bridge');

const rule = (id: string, over: Partial<FilterRule> = {}): FilterRule => ({
  id, name: `Filter ${id}`, enabled: true, priority: 1, matchType: 'all', conditions: [{ field: 'from', operator: 'contains', value: 'shop.test' }],
  actions: [{ type: 'archive' }], stopProcessing: false, createdAt: 1, updatedAt: 1, ...over,
});
const rulesOf: Record<string, FilterRule[]> = {};
const ok = () => vi.fn(async (..._args: unknown[]) => ({ success: true }) as { success: boolean; data?: unknown });
const api = {
  filters: { list: ok(), create: ok(), update: ok(), delete: ok(), reorder: ok(), applyToExisting: ok(), countMatches: ok() },
  folders: { list: ok() },
  labels: { list: ok(), create: ok() },
};
const setStore = (state: object) => act(() => { useEmailStore.setState(state as never); });
const button = (view: Mounted, text: string) => view.all('button').find((one) => one.textContent?.trim() === text) as HTMLButtonElement;
const click = async (element: Element | null | undefined) => { fire(element ?? null, 'click'); await settle(); await settle(); };
const heading = (view: Mounted) => view.find('h3')!.textContent;
const form = (view: Mounted) => view.find('[role="dialog"][aria-label]');
const choose = (select: Element, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, value);
  fire(select, 'change');
};
const optionsOf = (view: Mounted, label: string) => [...(view.byLabel(label) as HTMLSelectElement).options].map((option) => option.textContent);
const open = async () => { const view = render(<FiltersTab />); await settle(); await settle(); return view; };
/** "Filter messages like this" on mail of the account that is not active. */
const openFromHomeMail = () => { setPendingFilterDraft(filterDraftFromSender('sam@shop.test', 'home')!); return open(); };

beforeEach(() => {
  vi.clearAllMocks();
  consumePendingFilterDraft();
  accountLabels.clear();
  Object.assign(rulesOf, { work: [rule('w1')], home: [rule('h1'), rule('h2')] });
  api.filters.list.mockImplementation(async (accountId) => ({ success: true, data: rulesOf[accountId as string] }));
  api.filters.create.mockResolvedValue({ success: true, data: { id: 'new' } });
  api.filters.applyToExisting.mockResolvedValue({ success: true, data: { count: 2 } });
  api.filters.countMatches.mockResolvedValue({ success: true, data: { count: 2 } });
  api.folders.list.mockResolvedValue({ success: true, data: [{ id: 'f9', path: 'Family', name: 'Family' }] });
  api.labels.list.mockResolvedValue({ success: true, data: [{ id: 'l9', name: 'Kids', color: '#123456' }] });
  api.labels.create.mockResolvedValue({ success: true, data: { id: 'l10', name: 'Trips', color: '#123456' } });
  useEmailStore.setState({
    accounts: [{ id: 'work', email: 'me@work.test' }, { id: 'home', email: 'me@home.test' }], activeAccountId: 'work',
    folders: [{ id: 'f1', path: 'Projects', name: 'Projects' }], labels: [{ id: 'l1', name: 'Urgent', color: '#000000' }], loadLabels: async () => undefined,
  } as never, true);
  vi.stubGlobal('window', Object.assign(globalThis.window, { electronAPI: api }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('a filter made from mail of another account', () => {
  // THE regression of FILTER-SAVED-IN-WRONG-ACCOUNT: it was counted, saved and
  // applied in the active account. The mail it was made for came in as before, and
  // mail in the other mailbox was marked read. Nothing on the page named either.
  it('is counted, saved and applied there, and the page says so', async () => {
    const view = await openFromHomeMail();
    expect(heading(view)).toContain('me@home.test');
    expect(form(view)?.textContent).toContain('For mail in me@home.test');
    vi.useFakeTimers();
    const box = view.all('label').find((label) => label.textContent?.includes('existing emails'))!.querySelector('input')!;
    act(() => { box.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    vi.useRealTimers();
    expect(api.filters.countMatches).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'home');
    await click(button(view, 'Create filter'));
    expect(api.filters.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'From sam@shop.test' }), 'home');
    expect(api.filters.applyToExisting).toHaveBeenCalledExactlyOnceWith('new', 'home');
    // The list behind the form is that account's as well.
    expect(heading(view)).toContain('Filters (2)');
    expect(view.container.textContent).toContain('Filter h1');
    expect(view.container.textContent).not.toContain('Filter w1');
  });

  // Breaks: it offers folders and labels that the account does not have, and the
  // filter moves mail to nowhere.
  it('offers the folders and labels of that account', async () => {
    const view = await openFromHomeMail();
    await click(button(view, 'Add action'));
    choose(view.byLabel('Action 1')!, 'moveToFolder');
    expect(optionsOf(view, 'Action 1: folder')).toEqual(['Select folder…', 'Family']);
    choose(view.byLabel('Action 1')!, 'applyLabel');
    expect(optionsOf(view, 'Action 1: label')).toContain('Kids');
    expect(optionsOf(view, 'Action 1: label')).not.toContain('Urgent');
    expect(api.labels.list).toHaveBeenCalledWith('home');
  });

  // Breaks: "New label" makes the label in the active account, and the filter names
  // one that its own account does not have.
  it('makes a new label there', async () => {
    const view = await openFromHomeMail();
    await click(button(view, 'Add action'));
    choose(view.byLabel('Action 1')!, 'applyLabel');
    choose(view.byLabel('Action 1: label')!, '__new_label__');
    await settle();
    typeInto(view.find('input[placeholder="Label name"]')!, 'Trips');
    api.labels.list.mockResolvedValue({ success: true, data: [{ id: 'l10', name: 'Trips', color: '#123456' }] });
    await click(button(view, 'Create'));
    expect(api.labels.create.mock.calls[0]?.at(-1)).toBe('home');
    expect((view.byLabel('Action 1: label') as HTMLSelectElement).value).toBe('Trips');
    expect(optionsOf(view, 'Action 1: label')).toContain('Trips');
  });

  // Breaks: a list that could not be read looks like an account without folders.
  it.each([
    ['refused', () => api.folders.list.mockResolvedValue({ success: false })],
    ['broken off', () => api.folders.list.mockRejectedValue(new Error('gone'))],
  ])('says when its folders could not be read (%s)', async (_how, fail) => {
    fail();
    const view = await openFromHomeMail();
    await click(button(view, 'Add action'));
    choose(view.byLabel('Action 1')!, 'moveToFolder');
    expect(optionsOf(view, 'Action 1: folder')).toEqual(['The folders could not be loaded']);
    expect(button(view, 'Create filter').disabled).toBe(true);
  });
});

describe('the account the page is for', () => {
  // Breaks: a filter switched off, deleted or dragged on this page is one of
  // another mailbox.
  it('is named in every change, the active one by default', async () => {
    const view = await open();
    expect(heading(view)).toContain('me@work.test');
    expect(api.filters.list).toHaveBeenCalledExactlyOnceWith('work');
    await click(button(view, 'New filter'));
    expect(form(view)?.textContent).toContain('For mail in me@work.test');
    expect(api.folders.list).not.toHaveBeenCalled();
  });

  // Breaks: after another account is opened the page still lists, and changes, the
  // filters of the one before.
  it('changes with the account that is opened, and a late answer about the one before is dropped', async () => {
    let answerWork!: (answer: { success: boolean; data?: unknown }) => void;
    api.filters.list.mockImplementationOnce(() => new Promise((resolve) => { answerWork = resolve; }));
    const view = await open();
    setStore({ activeAccountId: 'home' });
    await settle();
    expect(heading(view)).toContain('Filters (2)');
    expect(heading(view)).toContain('me@home.test');
    await act(async () => { answerWork({ success: true, data: rulesOf.work }); });
    expect(view.container.textContent).not.toContain('Filter w1');
    expect(heading(view)).toContain('Filters (2)');
  });

  // Breaks: the filter in an open form changes its mailbox under the user's hands.
  it('stays while a filter is being written', async () => {
    const view = await open();
    await click(button(view, 'New filter'));
    typeInto(view.find('input[placeholder="Filter name"]')!, 'Shop');
    typeInto(view.find('input[placeholder="value"]')!, 'shop.test');
    setStore({ activeAccountId: 'home' });
    await settle();
    expect(form(view)?.textContent).toContain('For mail in me@work.test');
    await click(button(view, 'Create filter'));
    expect(api.filters.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'Shop' }), 'work');
  });
});
