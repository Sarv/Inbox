// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AIProgressPanel } from '../../../../../src/components/aibox/AIProgressPanel';
import { cleanup, render, settle } from '../../../../helpers/render';

const h = vi.hoisted(() => ({ progress: {} as Record<string, unknown> }));
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: () => ({ aiProcessing: true, aiProcessingProgress: h.progress, stopAIProcessing: () => {} }),
}));

const progress = (over: Record<string, unknown>) => ({
  current: 0, total: 40, currentBatch: 0, startTime: Date.now(), categorized: {}, errors: 0, ...over,
});

beforeEach(() => {
  vi.stubGlobal('window', Object.assign(globalThis.window, {
    electronAPI: { ai: { getCategoryDefinitions: async () => ({ success: true, data: [] }) } },
  }));
});
afterEach(cleanup);

describe('AIProgressPanel', () => {
  // Breaks: a run that has not begun its first batch reads "Batch 0 · 0s elapsed".
  it.each([
    [{ currentBatch: 0 }, 'Starting...'],
    [{ currentBatch: 1 }, 'Batch 1 · '],
    [{ total: 0 }, 'Looking for unprocessed emails...'],
  ])('says where the run is: %o', async (over, text) => {
    h.progress = progress(over);
    const view = render(<AIProgressPanel />);
    await settle();
    expect(view.container.textContent).toContain(text);
    expect(view.container.textContent).not.toContain('Batch 0');
  });
});
