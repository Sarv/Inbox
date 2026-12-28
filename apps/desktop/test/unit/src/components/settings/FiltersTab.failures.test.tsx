// @vitest-environment happy-dom
import type { FilterAction, FilterCondition, FilterRule } from '@sarvinbox/core';
import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../../packages/core/src/test-support/log-capture';
import { FiltersTab } from '../../../../../src/components/settings/FiltersTab';
import { consumePendingFilterDraft } from '../../../../../src/utils/filter-draft-bridge';
import { cleanup, fire, render, settle, toggle, typeInto, type Mounted } from '../../../../helpers/render';

// What the Filters page says when main refuses, what it will not save, and when
// it may close. A regression here is a filter that looks deleted or off and goes
// on moving mail, or a half-written filter lost to one stray click.

const store = vi.hoisted(() => ({
  folders: [{ id: 'f1', name: 'Work', path: 'Work' }, { id: 'f2', name: 'INBOX', path: 'INBOX' }] as unknown[],
  labels: [] as unknown[], loadLabels: async () => {}, accounts: [] as unknown[],
}));
vi.mock('../../../../../src/store/email-store', () => ({ useEmailStore: (select: (state: unknown) => unknown) => select(store) }));
vi.mock('../../../../../src/components/settings/BlockedSendersPanel', () => ({ BlockedSendersPanel: () => null }));

const rule = (over: Partial<FilterRule> = {}): FilterRule => ({
  id: 'r1', name: 'Deals', enabled: true, priority: 1, matchType: 'all',
  conditions: [{ field: 'from', operator: 'contains', value: 'shop.test' }],
  actions: [{ type: 'archive' }], stopProcessing: false, createdAt: 1, updatedAt: 1, ...over,
});

type Answer = { success: boolean; error?: string; data?: any };
const answers = (answer: Answer) => vi.fn(async (..._args: any[]): Promise<Answer> => answer);
const REFUSED: Answer = { success: false, error: 'Could not reach the mailbox.' };
const api = {
  filters: {
    list: answers({ success: true, data: [] }), create: answers({ success: true }), update: answers({ success: true }), delete: answers({ success: true }),
    reorder: answers({ success: true }), applyToExisting: answers({ success: true }), countMatches: answers({ success: true }),
  },
};

const button = (view: Mounted, text: string) => view.all('button').find((item) => item.textContent?.trim() === text) as HTMLButtonElement;
const alerts = (view: Mounted) => view.all('[role="alert"]').map((item) => item.textContent);
const form = (view: Mounted) => view.find('[role="dialog"][aria-label]');
const nameField = (view: Mounted) => view.find('input[placeholder="Filter name"]') as HTMLInputElement;
const selectWith = (view: Mounted, option: string) => (view.all('select') as HTMLSelectElement[]).find((select) => [...select.options].some((o) => o.value === option || o.textContent === option))!;
const choose = (select: HTMLSelectElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, value);
  fire(select, 'change');
};
/** A key as the browser sends it; whether anything behind the page got it. */
const press = (key: string, target: Element = document.body) => {
  let reached = false;
  const behind = () => { reached = true; };
  document.addEventListener('keydown', behind);
  act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
  document.removeEventListener('keydown', behind);
  return reached;
};

async function open(rules: FilterRule[] = []): Promise<Mounted> {
  api.filters.list.mockResolvedValue({ success: true, data: rules });
  const view = render(<FiltersTab />);
  await settle();
  return view;
}
async function newFilter(): Promise<Mounted> {
  const view = await open();
  fire(button(view, 'New filter'), 'click');
  typeInto(nameField(view), 'Shop');
  typeInto(view.find('input[placeholder="value"]'), 'shop.test');
  return view;
}

let logs: CapturedLogs;
beforeEach(() => {
  vi.clearAllMocks();
  consumePendingFilterDraft();
  for (const method of Object.values(api.filters)) method.mockReset().mockResolvedValue({ success: true });
  api.filters.create.mockResolvedValue({ success: true, data: { id: 'new' } });
  vi.stubGlobal('window', Object.assign(globalThis.window, { electronAPI: api }));
  logs = captureLogs({ getLogLevel, setLogLevel, setLogSink });
});
afterEach(() => {
  cleanup();
  logs.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a refused change', () => {
  // THE regression of settings-16: the filter vanished from the list, still
  // existed, and went on archiving mail.
  it('leaves a filter that was not deleted in the list, and says why', async () => {
    const view = await open([rule()]);
    api.filters.delete.mockResolvedValue(REFUSED);
    fire(view.byLabel('Delete filter'), 'click');
    fire(button(view, 'Delete'), 'click');
    await settle();
    expect(view.container.textContent).toContain('Deals');
    expect(alerts(view)).toEqual([REFUSED.error]);
    expect(api.filters.list).toHaveBeenCalledTimes(2);
  });

  // Breaks: a filter shows as off and keeps acting on mail.
  it('leaves the switch where it was', async () => {
    const view = await open([rule()]);
    const theSwitch = () => view.find('[role="switch"]')!;
    api.filters.update.mockResolvedValue({ success: false });
    fire(theSwitch(), 'click');
    await settle();
    expect(theSwitch().getAttribute('aria-checked')).toBe('true');
    expect(alerts(view)).toEqual(['Could not turn the filter off. Try again.']);
    // And the message goes with the next change that works.
    api.filters.update.mockResolvedValue({ success: true });
    fire(theSwitch(), 'click');
    await settle();
    expect(theSwitch().getAttribute('aria-checked')).toBe('false');
    expect(view.container.textContent).toContain('(disabled)');
    expect(alerts(view)).toEqual([]);
    api.filters.update.mockResolvedValue({ success: false });
    fire(theSwitch(), 'click');
    await settle();
    expect(alerts(view)).toEqual(['Could not turn the filter on. Try again.']);
  });

  // Breaks: the page shows an order the filters do not run in.
  it('puts the order back', async () => {
    const view = await open([rule(), rule({ id: 'r2', name: 'Bills' })]);
    api.filters.reorder.mockResolvedValue(REFUSED);
    const rows = view.all('[draggable="true"]');
    fire(rows[1]!, 'dragstart');
    fire(rows[0]!, 'drop');
    await settle();
    expect(api.filters.reorder).toHaveBeenCalledWith(['r2', 'r1'], undefined);
    const text = view.container.textContent!;
    expect(text.indexOf('Deals')).toBeLessThan(text.indexOf('Bills'));
    expect(alerts(view)).toEqual([REFUSED.error]);
  });

  // THE regression of workflow-tools-20: Save stopped spinning and nothing was said.
  it.each<[string, Answer | Error, string]>([
    ['is refused', REFUSED, REFUSED.error!],
    ['gives no reason', { success: false }, 'Could not save the filter. Try again.'],
    ['fails outright', new Error('sentinel shop.test'), 'Could not save the filter. Try again.'],
  ])('keeps the form and what is in it when a save %s', async (_how, outcome, sentence) => {
    const view = await newFilter();
    if (outcome instanceof Error) api.filters.create.mockRejectedValue(outcome); else api.filters.create.mockResolvedValue(outcome);
    fire(button(view, 'Create filter'), 'click');
    await settle();
    expect(nameField(view).value).toBe('Shop');
    expect(alerts(view)).toEqual([sentence]);
    expect(button(view, 'Create filter').disabled).toBe(false);
    expect(logs.containing('sentinel')).toEqual([]);
    api.filters.create.mockResolvedValue({ success: true, data: { id: 'new' } });
    fire(button(view, 'Create filter'), 'click');
    await settle();
    expect(form(view)).toBeNull();
    expect(alerts(view)).toEqual([]);
  });
});

describe('filters that cannot be read', () => {
  // THE regression: a failed read said "No filters yet", as if they were gone.
  it('are not shown as none, and can be asked for again', async () => {
    api.filters.list.mockResolvedValue({ success: false });
    const view = render(<FiltersTab />);
    await settle();
    expect(alerts(view)[0]).toContain('Could not load your filters.');
    expect(view.container.textContent).not.toContain('No filters yet');
    api.filters.list.mockResolvedValue({ success: true, data: [rule()] });
    fire(button(view, 'Try again'), 'click');
    await settle();
    expect(alerts(view)).toEqual([]);
    expect(view.container.textContent).toContain('Deals');
  });

  it('are none when there are none', async () => {
    const view = await open();
    expect(view.container.textContent).toContain('No filters yet');
  });
});

describe('what it will not save', () => {
  // THE regression: "Move to folder" with no folder was listed as active and did nothing.
  it.each<[string, string, string, string]>([
    ['moveToFolder', 'Choose a folder', 'Select folder…', 'Work'],
    ['applyLabel', 'Choose a label', 'Select label…', 'Bills'],
  ])('%s without its choice', async (type, hint, placeholder, value) => {
    store.labels = [{ name: 'Bills' }];
    const view = await newFilter();
    choose(selectWith(view, 'markRead'), type);
    expect(button(view, 'Create filter').disabled).toBe(true);
    expect(view.container.textContent).toContain(hint);
    choose(selectWith(view, placeholder), value);
    expect(view.container.textContent).not.toContain(hint);
    fire(button(view, 'Create filter'), 'click');
    await settle();
    expect(api.filters.create.mock.calls[0]![0].actions[0]).toEqual({ type, value });
  });

  // Breaks: a filter saved like that before, or whose folder or label is gone, looks like one that works (LT-127).
  it('and marks the saved ones that miss it', async () => {
    store.labels = [{ name: 'Bills' }];
    const view = await open([
      rule({ id: 'a', name: 'NoFolder', actions: [{ type: 'moveToFolder' }] as FilterAction[] }),
      rule({ id: 'b', name: 'GoneFolder', actions: [{ type: 'moveToFolder', value: 'Old' }] }),
      rule({ id: 'c', name: 'NoLabel', actions: [{ type: 'applyLabel', value: '' }] }),
      rule({ id: 'e', name: 'GoneLabel', actions: [{ type: 'applyLabel', value: 'Orders' }] }),
      rule({ id: 'f', name: 'HasLabel', actions: [{ type: 'applyLabel', value: 'Bills' }] }),
      rule({ id: 'd', name: 'Fine', actions: [{ type: 'moveToFolder', value: 'Work' }] }),
    ]);
    const marks = view.all('span').map((span) => span.textContent).filter((text) => text?.startsWith('(needs'));
    expect(marks).toEqual(['(needs a folder)', '(needs a folder)', '(needs a label)', '(needs a label)']);
  });

  // Breaks: every filter with a label is called broken while the labels are not read yet.
  it('but no label is missing before the labels are known', async () => {
    store.labels = [];
    const view = await open([rule({ id: 'a', actions: [{ type: 'applyLabel', value: 'Orders' }] })]);
    expect(view.container.textContent).not.toContain('needs a label');
  });
});

describe('closing the form', () => {
  const backdrop = (view: Mounted) => form(view)!.parentElement!;

  // THE regression of ui-consistency-15: one stray click, or selecting the
  // name's text with the mouse, threw the whole filter away. Escape did, and
  // went to the Inbox.
  it.each<[string, (view: Mounted) => void]>([
    ['a click beside it', (view) => fire(backdrop(view), 'mousedown')],
    ['the X', (view) => fire(view.byLabel('Cancel editing'), 'click')],
    ['Escape', (view) => { expect(press('Escape', nameField(view))).toBe(false); }],
  ])('by %s asks before it loses what was typed', async (_how, close) => {
    const view = await newFilter();
    close(view);
    expect(view.container.textContent).toContain('Discard this filter?');
    fire(button(view, 'Keep editing'), 'click');
    await settle();
    expect(nameField(view).value).toBe('Shop');
    close(view);
    fire(button(view, 'Discard'), 'click');
    await settle();
    expect(form(view)).toBeNull();
  });

  // Breaks: dragging out of a field while selecting its text counts as a click on the backdrop.
  it('is not what a press that started in the form does', async () => {
    const view = await newFilter();
    fire(nameField(view), 'mousedown');
    fire(backdrop(view), 'click');
    await settle();
    expect(nameField(view).value).toBe('Shop');
    expect(view.container.textContent).not.toContain('Discard');
  });

  // Breaks: a question about nothing, on every look at a filter.
  it('asks nothing when nothing was changed', async () => {
    const view = await open([rule()]);
    fire(view.byLabel('Edit filter'), 'click');
    expect(press('Escape')).toBe(false);
    await settle();
    expect(form(view)).toBeNull();
    // The key is the page's again.
    expect(press('Escape')).toBe(true);
  });

  // Breaks: Escape in the question, or in "New label", also closes the form under it.
  it('leaves Escape to the dialog on top', async () => {
    const view = await open([rule()]);
    fire(view.byLabel('Edit filter'), 'click');
    typeInto(nameField(view), 'Changed');
    press('Escape');
    expect(view.container.textContent).toContain('Discard your changes?');
    expect(press('Escape')).toBe(false);
    await settle();
    expect(view.container.textContent).not.toContain('Discard your changes?');
    expect(nameField(view).value).toBe('Changed');
    store.labels = [{ name: 'Bills' }];
    choose(selectWith(view, 'markRead'), 'applyLabel');
    choose(selectWith(view, 'Select label…'), '__new_label__');
    expect(view.find('input[placeholder="Label name"]')).not.toBeNull();
    press('Escape');
    await settle();
    expect(view.find('input[placeholder="Label name"]')).toBeNull();
    expect(nameField(view).value).toBe('Changed');
  });

  // Breaks: an input method's Escape (cancel this word) closes the form.
  it('is not what Escape means inside an input method', async () => {
    const view = await newFilter();
    act(() => { nameField(view).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })); });
    expect(view.container.textContent).not.toContain('Discard');
  });

  // Breaks: Tab walks out of the form into the page behind it.
  it('is the only way out: Tab stays inside', async () => {
    const view = await newFilter();
    const last = button(view, 'Create filter');
    last.focus();
    press('Tab', last);
    expect(form(view)!.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(last);
  });
});

describe('applying to existing emails', () => {
  const applyAnswers = async (answer: Answer | Error) => {
    const view = await newFilter();
    toggle(view.all('label').find((label) => label.textContent?.includes('existing emails'))!.querySelector('input'));
    if (answer instanceof Error) api.filters.applyToExisting.mockRejectedValue(answer); else api.filters.applyToExisting.mockResolvedValue(answer);
    fire(button(view, 'Create filter'), 'click');
    await settle();
    expect(api.filters.applyToExisting).toHaveBeenCalledWith('new', undefined);
    return view;
  };

  it('says how many, and then goes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const view = await applyAnswers({ success: true, data: { count: 1200, failed: 0 } });
    expect(view.find('[role="status"]')!.textContent).toBe(`Filter applied to ${(1200).toLocaleString()} existing emails.`);
    act(() => { vi.advanceTimersByTime(6000); });
    expect(view.find('[role="status"]')).toBeNull();
  });

  // THE regression of workflow-tools-13: a run that failed for part of the mail read as a full success.
  it('says what was left out, and keeps saying it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const view = await applyAnswers({ success: false, error: 'Some emails could not be changed.', data: { count: 1, failed: 3 } });
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(alerts(view)).toEqual(['Filter saved and applied to 1 existing email. Some emails could not be changed.']);
  });

  it('says when it did not run at all', async () => {
    const view = await applyAnswers(new Error('gone'));
    expect(alerts(view)).toEqual(['Filter saved. Could not apply the filter to existing emails.']);
  });

  // Breaks: a count that failed looks like "still counting", or like 0; a slow
  // count of the older text replaces the newer one.
  it('counts what is in the form now, and says when it cannot', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const view = await newFilter();
    let slow!: (answer: Answer) => void;
    api.filters.countMatches.mockReturnValueOnce(new Promise((resolve) => { slow = resolve; }));
    toggle(view.all('label').find((label) => label.textContent?.includes('existing emails'))!.querySelector('input'));
    await act(async () => { vi.advanceTimersByTime(400); });
    api.filters.countMatches.mockResolvedValue({ success: true, data: { count: 7 } });
    typeInto(view.find('input[placeholder="value"]'), 'news');
    await act(async () => { vi.advanceTimersByTime(400); });
    await act(async () => { slow({ success: true, data: { count: 99 } }); });
    expect(view.container.textContent).toContain('(7 matching)');
    api.filters.countMatches.mockResolvedValue({ success: false });
    typeInto(view.find('input[placeholder="value"]'), 'newer');
    await act(async () => { vi.advanceTimersByTime(400); });
    expect(view.container.textContent).toContain('(could not be counted)');
  });
});

describe('a Body condition', () => {
  const note = async (matchType: 'all' | 'any', conditions: FilterCondition[]) => {
    const view = await open([rule({ matchType, conditions })]);
    fire(view.byLabel('Edit filter'), 'click');
    return view.all('p').map((p) => p.textContent!).find((text) => text.startsWith('New mail arrives without its text'));
  };
  const body: FilterCondition = { field: 'body', operator: 'contains', value: 'invoice' };
  const from: FilterCondition = { field: 'from', operator: 'contains', value: 'shop.test' };

  // Breaks: the user waits for a filter that cannot act on new mail, with no word why.
  it('says what the filter does with new mail', async () => {
    expect(await note('all', [body, from])).toContain('does not act on it yet');
    cleanup();
    expect(await note('any', [body])).toContain('does not act on it yet');
    cleanup();
    expect(await note('any', [body, from])).toContain('only the other conditions count');
    cleanup();
    expect(await note('all', [from])).toBeUndefined();
  });
});

describe('the switch', () => {
  // THE regression of settings-15: var(--primary) holds bare numbers, no colour,
  // so the browser dropped it and there was no switch to see.
  it.each([[true, 'hsl(var(--primary))'], [false, 'hsl(var(--muted-foreground) / 0.4)']])('has a colour when enabled is %s', async (enabled, colour) => {
    const view = await open([rule({ enabled })]);
    const control = view.find('[role="switch"]')!;
    expect(control.style.backgroundColor).toBe(colour);
    expect(control.getAttribute('aria-checked')).toBe(String(enabled));
    expect(control.getAttribute('aria-label')).toBe('Filter Deals');
  });
});
