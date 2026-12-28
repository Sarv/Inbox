// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AGENT_CONFIG_KEY, DEFAULT_AGENT_SETTINGS } from '../../../../src/services/agent-settings';
import { act, cleanup, fire, render, settle } from '../../../helpers/render';

const mocks = vi.hoisted(() => ({ reloadInboxSettings: vi.fn(), goToEmailPage: vi.fn() }));
vi.mock('../../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  return { useEmailStore: create(() => ({ ...mocks })) };
});
const INBOX_ON_SCREEN = { viewingSection: null, selectedVirtualFolder: null, viewingAICategory: null, viewingSnoozed: false, searchQuery: '', emails: [{ id: 'e1' }] };

const save = (patch: object) => localStorage.setItem(AGENT_CONFIG_KEY, JSON.stringify({ ...DEFAULT_AGENT_SETTINGS, ...patch }));

// The order the lists were loaded in lives as long as the app: a fresh copy per test.
type Modules = Awaited<ReturnType<typeof load>>;
let app: Modules;
const load = async () => {
  vi.resetModules();
  // One after the other: imported at once, each would get a store of its own.
  const { useEmailStore } = await import('../../../../src/store/email-store');
  const order = await import('../../../../src/utils/inbox-order');
  const { SortOrderNote } = await import('../../../../src/components/email-list/SortOrderNote');
  const { AgentTab } = await import('../../../../src/components/settings/ai/AgentTab');
  return { ...order, SortOrderNote, AgentTab, set: (patch: object) => useEmailStore.setState(patch as never), emails: () => (useEmailStore.getState() as unknown as { emails: unknown[] }).emails };
};

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem('sarvinbox-agent-config-version', '4');
  window.electronAPI = {
    agent: { setConfig: vi.fn(async () => ({ success: true })), setEnabled: vi.fn(async () => ({ success: true })) },
    ai: { listPromptTemplates: vi.fn(async () => ({ success: true, data: [] })) },
  } as unknown as typeof window.electronAPI;
  app = await load();
  app.set(INBOX_ON_SCREEN);
  vi.clearAllMocks();
});
afterEach(cleanup);

describe('the order of the mail lists', () => {
  // Breaks: a list that keeps its rows (Starred, a category) stays in the old
  // order until it is left and opened again, so the choice seems ignored.
  it('reloads the inbox and gives flat views a new array to sort', () => {
    save({ autoPrioritize: true });
    const before = app.emails();
    app.saveInboxOrder('newest');
    expect(app.currentInboxOrder()).toBe('newest');
    expect(mocks.reloadInboxSettings).toHaveBeenCalledOnce();
    expect(app.emails()).toEqual(before);
    expect(app.emails()).not.toBe(before);
    expect(mocks.goToEmailPage).not.toHaveBeenCalled();
  });

  // Breaks: a section opened full size, or Important, keeps a page that was cut
  // in the old order.
  it.each([{ viewingSection: 'important' }, { selectedVirtualFolder: 'virtual-important' }])('reads the page on screen again from the start: %o', (view) => {
    app.set(view);
    app.saveInboxOrder('priority');
    expect(app.currentInboxOrder()).toBe('priority');
    expect(mocks.goToEmailPage).toHaveBeenCalledExactlyOnceWith(0);
  });

  // Breaks: choosing the order already in use reloads the whole inbox.
  it('does nothing when the order is already the chosen one', () => {
    app.saveInboxOrder('newest');
    expect(mocks.reloadInboxSettings).not.toHaveBeenCalled();
    expect(localStorage.getItem(AGENT_CONFIG_KEY)).toBeNull();
  });
});

describe('the "Sorted by priority" note', () => {
  // Breaks: someone with priority order sees dates out of order and nothing on
  // screen says why, or how to change it.
  it('is there only in priority order, and puts the list back to newest first', () => {
    save({ autoPrioritize: true });
    const view = render(<app.SortOrderNote />);
    expect(view.container.textContent).toContain('Sorted by priority');
    expect(mocks.reloadInboxSettings).not.toHaveBeenCalled();
    fire(view.find('button'), 'click');
    expect(view.container.textContent).toBe('');
    expect(app.currentInboxOrder()).toBe('newest');
    // Once: the click and the note itself both ask for it.
    expect(mocks.reloadInboxSettings).toHaveBeenCalledOnce();
    act(() => app.saveInboxOrder('priority'));
    expect(view.container.textContent).toContain('Sorted by priority');
    expect(mocks.reloadInboxSettings).toHaveBeenCalledTimes(2);
  });
});

describe('an order changed by another switch', () => {
  /** The list on screen, then the Email Agent tab in its place, a click on one of its switches, and the list again. */
  const throughTheAgentTab = async (label: string) => {
    render(<app.SortOrderNote />);
    cleanup();
    const tab = render(<app.AgentTab aiProviders={[{ id: 'p' }]} />);
    await settle();
    const row = tab.all('div').filter((div) => div.textContent?.startsWith(label) && div.querySelector('button, input[type="checkbox"]')).at(-1);
    fire(row!.querySelector('button, input[type="checkbox"]')!, 'click');
    await settle();
    cleanup();
    return render(<app.SortOrderNote />);
  };

  // Breaks: Smart Prioritize is turned on (or off) in Settings and the inbox
  // keeps the pages of the old order: the conversations the new order puts
  // first are on page 2, or the note says "Sorted by priority" over old rows.
  it('loads the lists again after the Smart prioritize switch', async () => {
    save({});
    const on = await throughTheAgentTab('Smart prioritize');
    expect(app.currentInboxOrder()).toBe('priority');
    expect(on.container.textContent).toContain('Sorted by priority');
    expect(mocks.reloadInboxSettings).toHaveBeenCalledOnce();
    cleanup();
    const off = await throughTheAgentTab('Smart prioritize');
    expect(app.currentInboxOrder()).toBe('newest');
    expect(off.container.textContent).toBe('');
    expect(mocks.reloadInboxSettings).toHaveBeenCalledTimes(2);
  });

  // Breaks: AI Assist is switched off, the lists read newest first, and their
  // pages are still cut by a score nobody updates.
  it('loads the lists again when AI Assist is switched off', async () => {
    save({ autoPrioritize: true });
    const view = await throughTheAgentTab('AI Assist');
    expect(app.currentInboxOrder()).toBe('newest');
    expect(view.container.textContent).toBe('');
    expect(mocks.reloadInboxSettings).toHaveBeenCalledOnce();
  });

  // Breaks: opening Settings and coming back loads the whole inbox every time.
  it('loads nothing again when the order did not change', () => {
    save({ autoPrioritize: true });
    render(<app.SortOrderNote />);
    cleanup();
    render(<app.SortOrderNote />);
    expect(mocks.reloadInboxSettings).not.toHaveBeenCalled();
  });

  // Breaks: the order is changed while a category is open, nothing can be
  // loaded under it, and the inbox behind it keeps the old pages for good.
  it.each([{ viewingAICategory: 'invoice' }, { viewingSnoozed: true }, { searchQuery: 'invoice' }])('waits until the list is on screen again: %o', (cover) => {
    save({ autoPrioritize: true });
    render(<app.SortOrderNote />);
    act(() => app.set(cover));
    const before = app.emails();
    act(() => app.saveInboxOrder('newest'));
    expect(app.emails()).not.toBe(before);
    expect(mocks.reloadInboxSettings).not.toHaveBeenCalled();
    act(() => app.set(INBOX_ON_SCREEN));
    expect(mocks.reloadInboxSettings).toHaveBeenCalledOnce();
  });
});
