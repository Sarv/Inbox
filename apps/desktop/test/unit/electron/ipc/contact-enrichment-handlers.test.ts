import { beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: the contact-enrichment bridge between the
// main-process scheduler and the renderer's LLM calls (a batch never reports
// done, so enrichment stalls), or `contact-enrichment:trigger-now` comes back.
// It was removed in 1.5.4 (CASA revalidation): nothing in the app called it.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  progress: vi.fn(),
  batchDone: vi.fn(),
  ready: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/services/contact-enrichment-scheduler', () => ({
  reportContactEnrichmentProgress: h.progress,
  reportBatchDone: h.batchDone,
  setEnrichmentRendererReady: h.ready,
}));

import { registerContactEnrichmentHandlers } from '../../../../electron/ipc/contact-enrichment-handlers';

const invoke = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!({}, ...args);

beforeEach(() => {
  h.handlers.clear();
  vi.clearAllMocks();
  registerContactEnrichmentHandlers();
});

describe('contact-enrichment IPC', () => {
  // Breaks: the removed channel is registered again, or one the renderer uses disappears.
  it('registers exactly the three channels the renderer uses', () => {
    expect([...h.handlers.keys()].sort()).toEqual([
      'contact-enrichment:report-batch-done',
      'contact-enrichment:report-progress',
      'contact-enrichment:set-ready',
    ]);
  });

  // Breaks: per-contact results or the batch-done signal stop reaching the scheduler.
  it('hands each report to the scheduler', async () => {
    const progress = { contactId: 'c1', ok: false, reason: 'llm_failed', batchId: 'b1' };
    await expect(invoke('contact-enrichment:report-progress', progress)).resolves.toEqual({ success: true });
    expect(h.progress).toHaveBeenCalledWith(progress);
    await expect(invoke('contact-enrichment:report-batch-done', { batchId: 'b1', continue: true })).resolves.toEqual({ success: true });
    expect(h.batchDone).toHaveBeenCalledWith({ batchId: 'b1', continue: true });
  });

  // Only a literal `true` marks the renderer ready. Breaks: a truthy non-boolean
  // from the window starts batches the renderer cannot take.
  it('marks the renderer ready only for true', async () => {
    await invoke('contact-enrichment:set-ready', true, 's1', 'r1');
    await invoke('contact-enrichment:set-ready', 'yes', 's1', 'r1');
    expect(h.ready.mock.calls).toEqual([[true, 's1', 'r1'], [false, 's1', 'r1']]);
  });
});
