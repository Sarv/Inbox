// @vitest-environment happy-dom
import type { FilterRule } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FiltersTab } from '../../../../../src/components/settings/FiltersTab';
import { consumePendingFilterDraft, filterDraftFromSender, setPendingFilterDraft } from '../../../../../src/utils/filter-draft-bridge';
import { cleanup, fire, render, settle, toggle, typeInto, type Mounted } from '../../../../helpers/render';

// The filter editor's "Skip AI checks" tickbox, and the draft "Filter messages
// like this" opens. A regression here is a filter that silently stops (or
// starts) keeping the AI away from mail, or the menu item doing nothing.

vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: (select: (state: unknown) => unknown) => select({ folders: [], labels: [], accounts: [] }),
}));
vi.mock('../../../../../src/components/settings/BlockedSendersPanel', () => ({ BlockedSendersPanel: () => null }));

const rule = (over: Partial<FilterRule>): FilterRule => ({
  id: 'r1', name: 'Deals', enabled: true, priority: 1, matchType: 'all',
  conditions: [{ field: 'from', operator: 'contains', value: 'deals@shop.test' }],
  actions: [{ type: 'skipAI' }], stopProcessing: false, createdAt: 1, updatedAt: 1, ...over,
});

const api = {
  filters: {
    list: vi.fn(async () => ({ success: true, data: [] as FilterRule[] })),
    create: vi.fn(async (input: unknown) => ({ success: true, data: { ...(input as object), id: 'new' } })),
    update: vi.fn(async () => ({ success: true })),
    delete: vi.fn(), reorder: vi.fn(), applyToExisting: vi.fn(), countMatches: vi.fn(),
  },
};

const skipBox = (view: Mounted) => view.all('label').find(label => label.textContent?.includes('Skip AI checks'))?.querySelector('input') as HTMLInputElement;
const saveButton = (view: Mounted) => view.all('button').find(button => /^(Create|Save) filter$/.test(button.textContent?.trim() ?? ''))!;
/** The action dropdowns in the "Then" rows (each lists "Mark as read"). */
const actionRows = (view: Mounted) => (view.all('select') as HTMLSelectElement[]).filter(select => [...select.options].some(option => option.value === 'markRead'));
const saved = () => (api.filters.create.mock.calls.at(-1)?.[0] ?? (api.filters.update.mock.calls.at(-1) as unknown[] | undefined)?.[1]) as { actions: unknown[]; conditions: unknown[]; name: string };

beforeEach(() => {
  vi.clearAllMocks();
  consumePendingFilterDraft();
  api.filters.list.mockResolvedValue({ success: true, data: [] });
  vi.stubGlobal('window', Object.assign(globalThis.window, { electronAPI: api }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('"Filter messages like this"', () => {
  // Breaks: the menu item's draft opens without the sender, or with an action
  // the user did not choose (saving would then, say, mark their mail read).
  it('opens a filter for the sender with only "Skip AI checks", and saves it as such', async () => {
    setPendingFilterDraft(filterDraftFromSender('noreply@email.alibaba.com')!);
    const view = render(<FiltersTab />);
    await settle();
    expect((view.find('input[placeholder="Filter name"]') as HTMLInputElement).value).toBe('From noreply@email.alibaba.com');
    expect((view.find('input[placeholder="value"]') as HTMLInputElement).value).toBe('noreply@email.alibaba.com');
    expect(actionRows(view)).toHaveLength(0);
    expect(skipBox(view).checked).toBe(true);
    // The only thing the filter does: it cannot be unticked into an empty filter.
    expect(skipBox(view).disabled).toBe(true);
    fire(saveButton(view), 'click');
    await settle();
    expect(saved()).toMatchObject({
      name: 'From noreply@email.alibaba.com',
      conditions: [{ field: 'from', operator: 'contains', value: 'noreply@email.alibaba.com' }],
      actions: [{ type: 'skipAI' }],
    });
  });
});

describe('the "Skip AI checks" tickbox', () => {
  // Breaks: the option does not say how far it goes, and the user believes their mail still goes to the AI, or that it never can (LT-029).
  it('says that no AI reads the mail in the background, and that the user still can ask', async () => {
    const view = render(<FiltersTab />);
    await settle();
    fire(view.all('button').find(button => button.textContent?.includes('New filter'))!, 'click');
    expect(skipBox(view).closest('label')?.textContent).toMatch(/No AI reads matching emails in the background.*contact details.*You can still ask it/s);
  });

  /** Open "New filter" and fill in a name and one condition. */
  const newFilter = async () => {
    const view = render(<FiltersTab />);
    await settle();
    fire(view.all('button').find(button => button.textContent?.includes('New filter'))!, 'click');
    typeInto(view.find('input[placeholder="Filter name"]'), 'Shop');
    typeInto(view.find('input[placeholder="value"]'), 'shop.test');
    return view;
  };

  // Breaks: a new filter stops keeping the AI away by default (the user's
  // stated default), or the tickbox is lost on save.
  it('is ticked on a new filter and saved after its other actions', async () => {
    const view = await newFilter();
    expect(skipBox(view).checked).toBe(true);
    fire(saveButton(view), 'click');
    await settle();
    expect(saved().actions).toEqual([{ type: 'markRead' }, { type: 'skipAI' }]);
  });

  // Breaks: unticking it does not take effect, so the AI stays away anyway.
  it('can be unticked', async () => {
    const view = await newFilter();
    toggle(skipBox(view));
    expect(skipBox(view).checked).toBe(false);
    fire(saveButton(view), 'click');
    await settle();
    expect(saved().actions).toEqual([{ type: 'markRead' }]);
  });

  // Breaks: "Skip AI checks" also shows up as an action row, so a filter can
  // carry it twice or the row and the tickbox disagree.
  it('is not offered as an action row', async () => {
    const view = await newFilter();
    const options = [...actionRows(view)[0]!.options].map(option => option.value);
    expect(options).not.toContain('skipAI');
    expect(options).toContain('markRead');
  });

  // Breaks: a filter with no action and the tickbox unticked can be saved
  // (a filter that does nothing).
  it('will not save a filter that does nothing', async () => {
    const view = await newFilter();
    toggle(skipBox(view));
    fire(view.byLabel('Remove action'), 'click');
    expect(actionRows(view)).toHaveLength(1); // the last row stays while unticked
    toggle(skipBox(view));
    fire(view.byLabel('Remove action'), 'click');
    expect(actionRows(view)).toHaveLength(0);
    expect(skipBox(view).disabled).toBe(true);
    expect(saveButton(view).hasAttribute('disabled')).toBe(false);
  });
});

describe('editing a saved filter', () => {
  // Breaks: editing a skip-only filter adds a "Mark as read" row the user never
  // chose (saving would start marking their mail read), or loses the option.
  it('opens a skip-only filter with no action rows and keeps it on save', async () => {
    api.filters.list.mockResolvedValue({ success: true, data: [rule({})] });
    const view = render(<FiltersTab />);
    await settle();
    expect(view.container.textContent).toContain('Skip AI checks');
    fire(view.byLabel('Edit filter'), 'click');
    expect(actionRows(view)).toHaveLength(0);
    expect(skipBox(view).checked).toBe(true);
    fire(saveButton(view), 'click');
    await settle();
    expect(api.filters.update).toHaveBeenCalledWith('r1', expect.objectContaining({ actions: [{ type: 'skipAI' }] }), undefined);
  });

  // Breaks: a filter saved before this option existed gains it on its next
  // edit, without the user ticking it.
  it('leaves the option off a filter that does not have it', async () => {
    api.filters.list.mockResolvedValue({ success: true, data: [rule({ actions: [{ type: 'star' }] })] });
    const view = render(<FiltersTab />);
    await settle();
    fire(view.byLabel('Edit filter'), 'click');
    expect(skipBox(view).checked).toBe(false);
    fire(saveButton(view), 'click');
    await settle();
    expect(api.filters.update).toHaveBeenCalledWith('r1', expect.objectContaining({ actions: [{ type: 'star' }] }), undefined);
  });
});
