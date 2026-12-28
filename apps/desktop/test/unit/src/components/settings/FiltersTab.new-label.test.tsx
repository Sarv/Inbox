// @vitest-environment happy-dom
import type { FilterRule, Label } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FiltersTab } from '../../../../../src/components/settings/FiltersTab';
import { cleanup, fire, render, settle, typeInto, type Mounted } from '../../../../helpers/render';

// "Create new label" in a filter's "Apply label" action. A regression here is
// a user who has to leave the filter half-made to create a label in
// Settings → Labels, a filter saved with the menu entry's placeholder value as
// its label, or the new label landing on the wrong action row.

const store = vi.hoisted(() => ({ labels: [] as Label[], loadLabels: async () => {}, accounts: [] as unknown[] }));
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: (select: (state: unknown) => unknown) => select({ folders: [], ...store }),
}));
vi.mock('../../../../../src/components/settings/BlockedSendersPanel', () => ({ BlockedSendersPanel: () => null }));

const label = (name: string): Label => ({ id: `l-${name}`, name, color: '#000' } as Label);

const api = {
  filters: {
    list: vi.fn(async () => ({ success: true, data: [] as FilterRule[] })),
    create: vi.fn(async (input: unknown) => ({ success: true, data: { ...(input as object), id: 'new' } })),
    update: vi.fn(), delete: vi.fn(), reorder: vi.fn(), applyToExisting: vi.fn(), countMatches: vi.fn(),
  },
  labels: {
    create: vi.fn(async (input: { name: string }) => {
      store.labels = [...store.labels, label(input.name)];
      return { success: true };
    }),
  },
};

/** Pick an option of a <select> the way a user does (see typeInto for why the native setter). */
function choose(select: HTMLSelectElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, value);
  fire(select, 'change');
}

/** The "Then" rows' action-type dropdowns, and the label dropdown beside each. */
const actionTypes = (view: Mounted) => (view.all('select') as HTMLSelectElement[]).filter(select => [...select.options].some(option => option.value === 'markRead'));
const labelSelects = (view: Mounted) => (view.all('select') as HTMLSelectElement[]).filter(select => [...select.options].some(option => option.textContent === 'Select label…'));
// CHANGED: the filter form is a dialog of its own now (named, unlike "New label").
const dialog = (view: Mounted) => view.container.ownerDocument.querySelector('[role="dialog"]:not([aria-label])');
const button = (view: Mounted, text: string) => view.all('button').find(item => item.textContent?.trim() === text || item.textContent?.trim().endsWith(text))!;

/** Open "New filter" with a name, a condition and its first action set to "Apply label". */
async function newLabelFilter(): Promise<Mounted> {
  const view = render(<FiltersTab />);
  await settle();
  fire(button(view, 'New filter'), 'click');
  typeInto(view.find('input[placeholder="Filter name"]'), 'Receipts');
  typeInto(view.find('input[placeholder="value"]'), 'shop.test');
  choose(actionTypes(view)[0]!, 'applyLabel');
  return view;
}

/** Fill in the New label dialog and press Create. */
async function createLabel(view: Mounted, name: string): Promise<void> {
  typeInto(dialog(view)!.querySelector('input[placeholder="Label name"]'), name);
  fire(button(view, 'Create'), 'click');
  await settle();
}

beforeEach(() => {
  vi.clearAllMocks();
  store.labels = [];
  vi.stubGlobal('window', Object.assign(globalThis.window, { electronAPI: api }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('"Create new label" in the Apply label action', () => {
  // Breaks: with labels already there, the user cannot make a new one from the
  // filter, or the filter is saved with the menu entry's own value.
  it('creates a label from the dropdown, picks it, and saves the filter with it', async () => {
    store.labels = [label('Work')];
    const view = await newLabelFilter();
    choose(labelSelects(view)[0]!, '__new_label__');
    expect(dialog(view)).not.toBeNull();
    expect(labelSelects(view)[0]!.value).toBe('');
    await createLabel(view, 'Shopping');
    expect(api.labels.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Shopping' }), undefined);
    expect(dialog(view)).toBeNull();
    expect(labelSelects(view)[0]!.value).toBe('Shopping');
    fire(button(view, 'Create filter'), 'click');
    await settle();
    expect((api.filters.create.mock.calls.at(-1)?.[0] as { actions: unknown[] }).actions)
      .toEqual([{ type: 'applyLabel', value: 'Shopping' }, { type: 'skipAI' }]);
  });

  // Breaks: an account with no labels yet sends the user to Settings → Labels
  // instead of letting them make the first one here.
  it('offers it as a button when there are no labels yet', async () => {
    const view = await newLabelFilter();
    expect(view.container.textContent).not.toContain('Settings → Labels');
    fire(button(view, 'Create new label'), 'click');
    await createLabel(view, 'First');
    expect(labelSelects(view)[0]!.value).toBe('First');
  });

  // Breaks: cancelling leaves a label picked, or creates one anyway.
  it('changes nothing when the dialog is cancelled', async () => {
    store.labels = [label('Work')];
    const view = await newLabelFilter();
    choose(labelSelects(view)[0]!, '__new_label__');
    fire(button(view, 'Cancel'), 'click');
    expect(dialog(view)).toBeNull();
    expect(api.labels.create).not.toHaveBeenCalled();
    expect(labelSelects(view)[0]!.value).toBe('');
  });

  // Breaks: a label the server refused (a duplicate name, a failed write) is
  // still picked, so the filter is saved with a label that does not exist.
  it('keeps the dialog open and picks nothing when creating fails', async () => {
    store.labels = [label('Work')];
    api.labels.create.mockResolvedValueOnce({ success: false, error: 'Label already exists' } as never);
    const view = await newLabelFilter();
    choose(labelSelects(view)[0]!, '__new_label__');
    await createLabel(view, 'Work');
    expect(dialog(view)?.textContent).toContain('Label already exists');
    expect(labelSelects(view)[0]!.value).toBe('');
  });

  // Breaks: the new label lands on another "Apply label" row than the one
  // that asked for it.
  it('fills in only the row that asked for it', async () => {
    store.labels = [label('Work')];
    const view = await newLabelFilter();
    fire(button(view, 'Add action'), 'click');
    choose(actionTypes(view)[1]!, 'applyLabel');
    choose(labelSelects(view)[0]!, 'Work');
    choose(labelSelects(view)[1]!, '__new_label__');
    await createLabel(view, 'Later');
    expect(labelSelects(view).map(select => select.value)).toEqual(['Work', 'Later']);
  });
});

// Breaks: a screen reader says "all conditions, Subject, contains, Archive" with no word of what each one is.
it('has a name for every choice in the form', async () => {
  const view = await newLabelFilter();
  store.labels = [label('Work')];
  choose(actionTypes(view)[0]!, 'moveToFolder');
  fire(button(view, 'Add condition'), 'click');
  fire(button(view, 'Add action'), 'click');
  choose(actionTypes(view)[1]!, 'applyLabel');
  const names = view.all('select, input[placeholder="value"]').map((field) => field.getAttribute('aria-label'));
  expect(names).toEqual(['How many conditions must match', 'Condition 1: where to look', 'Condition 1: how to compare', 'Condition 1: value',
    'Condition 2: where to look', 'Condition 2: how to compare', 'Condition 2: value', 'Action 1', 'Action 1: folder', 'Action 2', 'Action 2: label']);
});
