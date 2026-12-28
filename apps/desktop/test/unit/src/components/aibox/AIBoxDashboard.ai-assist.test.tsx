// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const provider = vi.hoisted(() => ({ connected: true }));
vi.mock('../../../../../src/services/ai-service', () => ({ getDefaultProvider: () => (provider.connected ? { id: 'p1' } : null) }));

import { AIBoxDashboard } from '../../../../../src/components/aibox/AIBoxDashboard';
import { act, cleanup, fire, render, settle } from '../../../../helpers/render';

// What breaks if this suite goes red: the AI dashboard's "Start Processing"
// button looks usable while AI Assist is off. The run it starts refuses to send
// mail with AI Assist off (the one sorting switch), so without this the click
// silently does nothing and the user is not told why.

const h = vi.hoisted(() => ({
  processEmailsForAICategorization: vi.fn(async () => {}),
  loadAICategoryEmails: vi.fn(async (_category: string) => {}),
  aiProcessingError: null as string | null,
  folders: [] as Array<{ id: string; path: string }>,
  selectFolder: vi.fn((_id: string) => {}),
}));

vi.mock('../../../../../src/store/email-store', () => {
  const state = {
    aiCategoryCountsLastUpdate: 0,
    aiProcessing: false,
    get aiProcessingError() { return h.aiProcessingError; },
    get folders() { return h.folders; },
    selectFolder: h.selectFolder,
    loadAICategoryEmails: h.loadAICategoryEmails,
    processEmailsForAICategorization: h.processEmailsForAICategorization,
  };
  return { useEmailStore: Object.assign(() => state, { setState: () => {}, getState: () => state }) };
});

const api = {
  ai: {
    getCategoryDefinitions: vi.fn(async () => ({ success: true, data: [] as Array<Record<string, unknown>> })),
    getCategoryCounts: vi.fn(async (_folderId?: string) => ({ success: true, data: {} })),
    getUnprocessedEmailCount: vi.fn(async () => ({ success: true, data: 0 })),
    getProcessingBreakdown: vi.fn(async (): Promise<{ success: boolean; data?: Record<string, number> }> => ({ success: false })),
  },
  emails: {
    getBodyDownloadState: vi.fn(async () => ({ success: true, data: { active: false } })),
    onBodyDownloadProgress: vi.fn(() => () => {}),
  },
};

const mount = async () => {
  const view = render(<AIBoxDashboard />);
  await settle();
  const button = view.all('button').find((b) => /Start Processing|Process More/.test(b.textContent ?? '')) as HTMLButtonElement;
  return { view, button, note: view.find('[data-testid="ai-assist-off-note"]') };
};

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  h.aiProcessingError = null;
  h.folders = [{ id: 'archive-id', path: 'Archive' }, { id: 'inbox-id', path: 'INBOX' }];
  provider.connected = true;
  vi.stubGlobal('window', Object.assign(globalThis.window, { electronAPI: api }));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('AIBoxDashboard "Start Processing" and AI Assist', () => {
  // Breaks: a button that silently does nothing, with no reason given.
  it('is disabled, with the reason, while AI Assist is off', async () => {
    localStorage.setItem('sarvinbox-agent-config', JSON.stringify({ enabled: false }));
    localStorage.setItem('sarvinbox-agent-config-version', '2');
    const { button, note } = await mount();
    expect(button.disabled).toBe(true);
    expect(note?.textContent).toContain('AI Assist is off');
    fire(button, 'click');
    expect(h.processEmailsForAICategorization).not.toHaveBeenCalled();
  });

  // Breaks: the manual run can no longer be started with AI Assist on.
  it('starts the run while AI Assist is on', async () => {
    const { button, note } = await mount();
    expect(button.disabled).toBe(false);
    expect(note).toBeNull();
    fire(button, 'click');
    expect(h.processEmailsForAICategorization).toHaveBeenCalledTimes(1);
    expect(startFailureNote()).toBeNull();
  });

  // Breaks: a run that did not start leaves the user with the button back and
  // no word of why (the start used to fail silently).
  it("shows main's sentence when the last run did not start, with the button back", async () => {
    h.aiProcessingError = 'Could not start categorizing your emails.';
    const { button } = await mount();
    expect(button.disabled).toBe(false);
    const error = startFailureNote();
    expect(error?.textContent).toBe('Could not start categorizing your emails.');
    expect(error?.getAttribute('role')).toBe('alert');
  });
});

function startFailureNote(): Element | null {
  return document.querySelector('[data-testid="ai-processing-error"]');
}

describe('AI Dashboard category navigation and processing scopes', () => {
  it('lets app navigation guard the category action before changing the mail view', async () => {
    api.ai.getCategoryDefinitions.mockResolvedValueOnce({ success: true, data: [
      { slug: 'finance', name: 'Finance', icon: 'Tag', color: 'blue', isEnabled: true },
    ] });
    api.ai.getCategoryCounts.mockResolvedValueOnce({ success: true, data: { finance: 12 } });
    const onNavigateToCategory = vi.fn();
    const view = render(<AIBoxDashboard onNavigateToCategory={onNavigateToCategory} />);
    await settle();
    fire(view.all('button').find((element) => element.textContent?.includes('Finance')) ?? null, 'click');
    expect(onNavigateToCategory).toHaveBeenCalledWith('finance');
    expect(h.loadAICategoryEmails).not.toHaveBeenCalled();
  });

  it('loads category mail when used without an app navigation callback', async () => {
    api.ai.getCategoryDefinitions.mockResolvedValueOnce({ success: true, data: [
      { slug: 'finance', name: 'Finance', icon: 'Tag', color: 'blue', isEnabled: true },
    ] });
    api.ai.getCategoryCounts.mockResolvedValueOnce({ success: true, data: { finance: 12 } });
    const { view } = await mount();
    fire(view.all('button').find((element) => element.textContent?.includes('Finance')) ?? null, 'click');
    expect(h.loadAICategoryEmails).toHaveBeenCalledWith('finance');
    // The list opens in the Inbox the tile counted, whatever folder was open before.
    expect(h.selectFolder).toHaveBeenCalledExactlyOnceWith('inbox-id');
    expect(h.selectFolder.mock.invocationCallOrder[0]).toBeLessThan(h.loadAICategoryEmails.mock.invocationCallOrder[0]!);
  });

  // Breaks: a tile says 28 because archived mail counts, and the list it opens shows 14.
  it('counts the unread mail of the Inbox, and nothing before its folders are known', async () => {
    h.folders = [];
    const { view } = await mount();
    expect(api.ai.getCategoryCounts).not.toHaveBeenCalled();
    h.folders = [{ id: 'archive-id', path: 'Archive' }, { id: 'inbox-id', path: 'INBOX' }];
    view.rerender(<AIBoxDashboard />);
    await settle();
    expect(api.ai.getCategoryCounts).toHaveBeenCalledExactlyOnceWith('inbox-id');
  });

  // Breaks: after another account was opened, a late answer puts the numbers of the one
  // before on its tiles.
  it('drops the counts of an Inbox that is no longer on screen', async () => {
    api.ai.getCategoryDefinitions.mockResolvedValueOnce({ success: true, data: [
      { slug: 'finance', name: 'Finance', icon: 'Tag', color: 'blue', isEnabled: true },
    ] });
    let answerFirst!: (value: { success: boolean; data: Record<string, number> }) => void;
    api.ai.getCategoryCounts.mockImplementationOnce(() => new Promise(resolve => { answerFirst = resolve; }));
    api.ai.getCategoryCounts.mockResolvedValueOnce({ success: true, data: { finance: 3 } });
    const { view } = await mount();
    h.folders = [{ id: 'other-inbox', path: 'INBOX' }];
    view.rerender(<AIBoxDashboard />);
    await settle();
    await act(async () => { answerFirst({ success: true, data: { finance: 77 } }); });
    const tile = view.all('button').find((element) => element.textContent?.includes('Finance'));
    expect(tile?.textContent).toContain('3');
    expect(tile?.textContent).not.toContain('77');
  });

  it('keeps processing-window backlog separate from all synced mail completed by the agent', async () => {
    api.ai.getCategoryCounts.mockResolvedValueOnce({ success: true, data: { finance: 2, important: 2 } });
    api.ai.getProcessingBreakdown.mockResolvedValueOnce({ success: true, data: {
      total: 50, withBody: 30, noBody: 20, readSkipped: 5,
      aiProcessed: 15, closedWithoutAI: 1234, eligibleNow: 2, unreadWithBody: 10, unreadNoBody: 8,
      agentPending: 3, agentDone: 20, pending: 5,
    } });
    const { view } = await mount();
    const rows = view.all('div').filter((element) => element.children.length === 2
      && element.firstElementChild?.tagName === 'SPAN'
      && element.lastElementChild?.tagName === 'SPAN');
    const valueFor = (label: string) => rows.find((row) => row.firstElementChild?.textContent === label)?.lastElementChild?.textContent;
    expect(valueFor('Waiting for priority + actions (current processing window)')).toBe('3');
    expect(valueFor('Gone through, with or without the AI (all synced mail)')).toBe('20');
    expect(valueFor('Sorted by the AI')).toBe('15');
    expect(valueFor('Not sorted by the AI (AI off, skipped or no answer)')).toBe('1,234');
    expect(view.container.textContent).toContain('15 sorted by the AI');
    expect(view.container.textContent).toContain('75% complete');
    expect(view.container.textContent).not.toContain('4 sorted by the AI');
  });

  // Breaks: "100% complete" while mail waits, or a full progress bar in a mailbox whose AI
  // was never switched on or has no provider.
  it.each([
    ['the AI works', true, true, '99% complete'],
    ['AI Assist is off', false, true, null],
    ['no provider is connected', true, false, null],
  ])('shows progress only while there is some: %s', async (_when, assist, connected, percent) => {
    if (!assist) {
      localStorage.setItem('sarvinbox-agent-config', JSON.stringify({ enabled: false }));
      localStorage.setItem('sarvinbox-agent-config-version', '2');
    }
    provider.connected = connected;
    api.ai.getProcessingBreakdown.mockResolvedValueOnce({ success: true, data: {
      total: 25_000, withBody: 25_000, noBody: 0, readSkipped: 0, aiProcessed: 24_999, closedWithoutAI: 0,
      eligibleNow: 1, unreadWithBody: 1, unreadNoBody: 0, agentPending: 1, agentDone: 24_999, pending: 1,
    } });
    const { view } = await mount();
    expect(view.container.textContent).toContain('24,999 sorted by the AI');
    expect(view.find('[data-testid="ai-progress"]') !== null).toBe(percent !== null);
    if (percent) expect(view.container.textContent).toContain(percent);
    else expect(view.container.textContent).not.toMatch(/% complete|pending|100%/);
  });

  it('retains processing history and category cards when all categorized conversations are read', async () => {
    api.ai.getCategoryDefinitions.mockResolvedValueOnce({ success: true, data: [
      { slug: 'finance', name: 'Finance', icon: 'Tag', color: 'blue', isEnabled: true },
    ] });
    api.ai.getCategoryCounts.mockResolvedValueOnce({ success: true, data: { finance: 0 } });
    api.ai.getProcessingBreakdown.mockResolvedValueOnce({ success: true, data: {
      total: 15, withBody: 15, noBody: 0, readSkipped: 15,
      aiProcessed: 15, eligibleNow: 0, unreadWithBody: 0, unreadNoBody: 0,
      agentPending: 0, agentDone: 15, pending: 0,
    } });
    const { view } = await mount();
    expect(view.container.textContent).toContain('15 sorted by the AI');
    expect(view.container.textContent).toContain('Unread conversations in the Inbox by category');
    expect(view.all('button').some((element) => element.textContent?.includes('Finance'))).toBe(true);
    expect(view.container.textContent).not.toContain('No categories yet');
  });
});
