import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../../packages/core/src/test-support/heavy-test-timeout';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(1_000) });

// CategoryBadges owns a renderer-only cache that helpers.ts touches; stub it so
// the module graph under test stays free of IPC/DOM side effects.
vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({
  clearCategoryBadgeCache: vi.fn(),
  applyEmailCategories: vi.fn(),
  getCachedCategorySlugs: vi.fn(() => []),
  warmCategoryDefs: vi.fn(),
}));

// The renderer's two categorization entry points. What breaks if this suite goes
// red: the "Start Processing" button sends mail to the AI provider while AI
// Assist (the one sorting switch) is off; or a value left behind by the removed
// "Smart Email Categorization" switch keeps blocking the button, or the
// provider handoff to the main-process pipeline, for users who once used it.

const store = new Map<string, string>();
const api = {
  aiCategorization: { start: vi.fn(async (..._args: unknown[]): Promise<{ success: boolean; error?: string; code?: string }> => ({ success: true })) },
  agent: {
    setAIConfig: vi.fn(async () => ({ success: true })),
    setConfig: vi.fn(async () => ({ success: true })),
  },
};

const PROVIDER = { id: 'p1', name: 'Test', type: 'openai', apiKey: 'k', model: 'm', isDefault: true };
const OLD_SWITCH_OFF = JSON.stringify([{ id: 'email-categorization', enabled: false }]);

const loadSlice = async () => {
  vi.resetModules();
  const state: Record<string, unknown> = { aiProcessing: false };
  const set = vi.fn((patch: Record<string, unknown>) => { Object.assign(state, patch); });
  const mod = await import('../../../../../src/store/slices/search-ai-slice');
  return { slice: mod.createSearchAISlice(set as any, (() => state) as any, {} as any), set, state };
};

/** AI Assist as the Email Agent tab saves it. */
const aiAssist = (enabled: boolean) => {
  store.set('sarvinbox-agent-config-version', '2');
  store.set('sarvinbox-agent-config', JSON.stringify({ enabled }));
};

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  };
  (globalThis as any).window = { electronAPI: api };
  store.set('sarvinbox-ai-settings', JSON.stringify({ providers: [PROVIDER] }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  delete (globalThis as any).localStorage;
  delete (globalThis as any).window;
  vi.restoreAllMocks();
});

describe('processEmailsForAICategorization (the manual "Start Processing" run)', () => {
  // Breaks: AI Assist says "when off, no LLM calls are made", and the manual
  // run sends mail anyway.
  it('sends nothing while AI Assist is off', async () => {
    aiAssist(false);
    const { slice, set } = await loadSlice();
    await slice.processEmailsForAICategorization();
    expect(api.aiCategorization.start).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalledWith({ aiProcessing: true });
  });

  // Breaks: an AI Assist setting the app cannot read lets the run send mail.
  it('sends nothing when the stored AI Assist setting is unreadable', async () => {
    store.set('sarvinbox-agent-config', '{"enabled":tr');
    const { slice } = await loadSlice();
    await slice.processEmailsForAICategorization();
    expect(api.aiCategorization.start).not.toHaveBeenCalled();
  });

  // Breaks: the run no longer starts for a user with a provider and AI Assist on.
  it('starts the run with the default provider while AI Assist is on', async () => {
    aiAssist(true);
    const { slice } = await loadSlice();
    await slice.processEmailsForAICategorization();
    expect(api.aiCategorization.start).toHaveBeenCalledTimes(1);
    expect(api.aiCategorization.start.mock.calls[0]).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'openai', model: 'm' }),
      'bulk',
    ]));
  });

  // A start main refused or could not make sends no complete or error event,
  // so the answer must end "processing". Breaks: the progress panel waits
  // forever, "Start Processing" never comes back, and the user is not told why.
  it('ends processing and keeps main\'s sentence on a failure main answered', async () => {
    aiAssist(true);
    api.aiCategorization.start.mockImplementationOnce(async () => ({ success: false, error: 'Could not start categorizing your emails.' }));
    const { slice, state } = await loadSlice();
    await slice.processEmailsForAICategorization();
    expect(state).toMatchObject({ aiProcessing: false, aiProcessingProgress: null, aiProcessingError: 'Could not start categorizing your emails.' });
  });

  // Behaviour changed (R1 review): a run already going in main used to end
  // "processing" here with a red "Already running". After a window reload
  // (which forgets the run and offers Start again) that hid the live run: its
  // progress panel is gated on aiProcessing, and the red text stayed after the
  // run finished. Breaks: the dashboard says nothing is running while main runs.
  it('keeps showing the live run, with no error, when main says one is already going', async () => {
    aiAssist(true);
    api.aiCategorization.start.mockImplementationOnce(async () => ({
      success: false, error: 'Your emails are already being categorized.', code: 'ALREADY_IN_PROGRESS',
    }));
    const { slice, state } = await loadSlice();
    state.aiProcessingError = 'Could not start categorizing your emails.';
    await slice.processEmailsForAICategorization();
    expect(state).toMatchObject({ aiProcessing: true, aiProcessingError: null });
  });

  // An IPC that rejects (main restarting under the window) is a failed start
  // too. Breaks: the rejection escapes the click handler and the panel spins.
  it('ends processing with a fixed sentence when the call itself fails', async () => {
    aiAssist(true);
    api.aiCategorization.start.mockImplementationOnce(async () => { throw new Error('sentinel: no handler registered'); });
    const { slice, state } = await loadSlice();
    await expect(slice.processEmailsForAICategorization()).resolves.toBeUndefined();
    expect(state).toMatchObject({ aiProcessing: false, aiProcessingError: 'Could not start categorizing your emails.' });
    // One line for it, without the error's text (the renderer forwards warn to app.log).
    const written = vi.mocked(console.warn).mock.calls.map((args) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    expect(written.filter((l) => l.includes('could not be started'))).toHaveLength(1);
    expect(written.filter((l) => l.includes('sentinel'))).toEqual([]);
  });

  // Breaks: a run that did start is ended by the renderer (main's complete
  // event ends it), or the previous failure's sentence stays on screen.
  it('keeps processing on, and clears the old sentence, when the run starts', async () => {
    aiAssist(true);
    const { slice, state } = await loadSlice();
    state.aiProcessingError = 'Could not start categorizing your emails.';
    await slice.processEmailsForAICategorization();
    expect(state).toMatchObject({ aiProcessing: true, aiProcessingError: null });
  });

  // Breaks: the removed switch's leftover "off" still blocks the button.
  it('ignores a leftover value of the removed Categorization switch', async () => {
    store.set('sarvinbox-ai-features', OLD_SWITCH_OFF);
    const { slice } = await loadSlice();
    await slice.processEmailsForAICategorization();
    expect(api.aiCategorization.start).toHaveBeenCalledTimes(1);
  });
});

describe('startAutoAICategorization (the provider handoff to the pipeline)', () => {
  // Breaks: users who once switched the old Categorization toggle off never
  // hand a changed provider to the pipeline again. The handoff sends no mail;
  // the pipeline in main decides that, from AI Assist.
  it('hands the provider to the pipeline regardless of the removed switch', async () => {
    store.set('sarvinbox-ai-features', OLD_SWITCH_OFF);
    const { slice } = await loadSlice();
    slice.startAutoAICategorization();
    expect(api.agent.setAIConfig).toHaveBeenCalledTimes(1);
    expect(api.agent.setAIConfig.mock.calls[0]).toEqual([expect.objectContaining({ type: 'openai', model: 'm' })]);
  });
});
