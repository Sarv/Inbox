import { afterEach, describe, expect, it, vi } from 'vitest';

import { setupAICategorizationListeners } from '../../../../src/store/helpers';

// The end of a manual AI categorization run, as the dashboard hears it from
// main. Each test names the regression it guards.

vi.mock('../../../../src/components/email-list/CategoryBadges', () => ({
  clearCategoryBadgeCache: vi.fn(),
  applyEmailCategories: vi.fn(),
}));
vi.mock('../../../../src/services/ai-service', () => ({
  reportAIHealthy: vi.fn(),
  reportAIUnhealthy: vi.fn(),
  getDefaultProvider: vi.fn(() => null as unknown),
  syncAIProviderToMain: vi.fn(),
}));

const SENTINEL = 'sentinel-provider-reply: Dear Bob, your invoice';

const setup = () => {
  const handlers: Record<string, (payload?: any) => void> = {};
  const capture = (name: string) => vi.fn((cb: (p?: any) => void) => { handlers[name] = cb; });
  (globalThis as any).window = {
    electronAPI: {
      aiCategorization: { onProgress: capture('progress'), onComplete: capture('complete'), onError: capture('error'), onLog: capture('log') },
      agent: { onEmailProcessed: capture('emailProcessed'), onPipelineAIStatus: capture('pipelineStatus'), onDraftReady: capture('draftReady') },
      drafts: { onRemoved: capture('draftsRemoved') },
    },
  };
  const state: Record<string, any> = { aiProcessingError: 'Could not start categorizing your emails.', _reloadCurrentView: vi.fn() };
  const store = { setState: vi.fn((patch: Record<string, unknown>) => { Object.assign(state, patch); }), getState: () => state };
  setupAICategorizationListeners(store);
  return { handlers, state };
};

afterEach(() => {
  delete (globalThis as any).window;
  vi.restoreAllMocks();
});

describe('a categorization run ending', () => {
  // Breaks: an earlier start's red sentence stays on the dashboard after the
  // run it was about has long finished (R1 review: complete/error never
  // cleared aiProcessingError).
  it.each(['complete', 'error'])('clears an earlier start\'s sentence on %s', (event) => {
    const { handlers, state } = setup();
    handlers[event]({ ok: true, terminal: false });
    expect(state).toMatchObject({ aiProcessing: false, aiProcessingProgress: null, aiProcessingError: null });
  });

  // Breaks: "Process More" comes back without a word after the provider failed: main's
  // reason arrives with the run's end and never reaches the dashboard.
  it('shows why mail stayed unsorted, until a run sorts it', () => {
    const { handlers, state } = setup();
    handlers.error({ terminal: false, kind: 'upstream' });
    handlers.complete({ ok: false, problem: 'The AI provider timed out. Sorting is tried again on its own.' });
    expect(state.aiProcessingError).toBe('The AI provider timed out. Sorting is tried again on its own.');
    handlers.complete({ ok: true, problem: null });
    expect(state.aiProcessingError).toBeNull();
  });

  // Log privacy. Breaks: main's error wording (it can quote the provider's
  // reply about the mail it was sent) is written to app.log by the renderer.
  it('logs a run\'s failure by kind and status, never its wording', () => {
    const lines: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    }
    const { handlers } = setup();
    handlers.error({ message: SENTINEL, reason: SENTINEL, terminal: false, kind: 'transient', status: 503 });
    expect(lines.filter((l) => l.includes('AI categorization error from main'))).toEqual([
      expect.stringContaining('kind=transient terminal=false status=503'),
    ]);
    expect(lines.filter((l) => l.includes('sentinel'))).toEqual([]);
  });
});
