import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.doUnmock('../../../../src/services/ai-service');
  vi.resetModules();
});

describe('the rows of a list and their number', () => {
  // Breaks: every change of a list loads the AI service and all it needs with it
  // (three times the time), and each test of a list action waits for that first:
  // on a slow build machine longer than a test may take, with nothing wrong.
  it.each([
    ['delete, archive and undo', () => import('../../../../src/store/slices/email-actions-slice')],
    ['the pages of a list', () => import('../../../../src/store/paged-list')],
    ['the title above a list', () => import('../../../../src/components/email-list/list-header-view')],
  ])('are had without the AI service: %s', async (_what, load) => {
    const loaded = vi.fn();
    vi.resetModules();
    vi.doMock('../../../../src/services/ai-service', () => { loaded(); return {}; });
    await load();
    expect(loaded).not.toHaveBeenCalled();
  });
});
