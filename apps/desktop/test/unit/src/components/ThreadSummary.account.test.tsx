// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: a thread summary is read from, or cached
// into, the wrong account. The cache is keyed by thread id, which every
// account that received the conversation shares; All Inboxes shows other
// accounts' threads. The component used to send only the thread id, so main
// always used the ACTIVE account — showing its summary on another account's
// thread, and storing another account's summary in it.

vi.mock('../../../../src/services/ai-service', () => ({
  generateThreadSummary: vi.fn(async () => ({ summary: 'S', keyPoints: ['k'], participants: ['p'], confidence: 0.9 })),
  isThreadSummariesEnabled: () => true,
  getDefaultProvider: () => ({ model: 'test-model' }),
  getCurrentUserEmail: () => '',
}));
vi.mock('../../../../src/components/email-detail/chat-message-adapter', () => ({
  chatMessagesFromThread: () => [],
  toEpochSeconds: (value: number) => value,
}));

import { ThreadSummary } from '../../../../src/components/ThreadSummary';
import { cleanup, render } from '../../../helpers/render';

const getThreadSummary = vi.fn();
const saveThreadSummary = vi.fn();
const emails = [
  { id: 'e1', subject: 'S', fromAddress: 'a@x.test', toAddress: 'b@x.test', date: 1, cleanBody: 'one' },
  { id: 'e2', subject: 'S', fromAddress: 'b@x.test', toAddress: 'a@x.test', date: 2, cleanBody: 'two' },
] as never[];

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

beforeEach(() => {
  getThreadSummary.mockReset().mockResolvedValue({ success: true, data: null });
  saveThreadSummary.mockReset().mockResolvedValue({ success: true });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    ai: { getThreadSummary, saveThreadSummary },
    extensions: { invoke: vi.fn(async () => ({ success: true, data: { served: false } })) },
  };
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ThreadSummary — the owning account', () => {
  // Breaks: the cached summary of a non-active account's thread is looked up
  // in the active account's cache (the same thread id lives in both).
  it("reads the cache from the thread's own account", async () => {
    render(<ThreadSummary threadId="t-shared" emails={emails} accountId="acct-b" />);
    await settle();
    expect(getThreadSummary).toHaveBeenCalledExactlyOnceWith('t-shared', 'acct-b');
  });

  // Breaks: a summary generated for account B's thread is stored in the
  // active account's cache.
  it("caches a generated summary in the thread's own account", async () => {
    const view = render(<ThreadSummary threadId="t-shared" emails={emails} accountId="acct-b" />);
    await settle();
    const button = [...view.container.querySelectorAll('button')].find((b) => b.textContent?.includes('Summarize'));
    await act(async () => { button!.click(); });
    await settle();
    expect(saveThreadSummary).toHaveBeenCalledOnce();
    expect(saveThreadSummary.mock.calls[0][0]).toMatchObject({ threadId: 't-shared', summary: 'S', emailCount: 2 });
    expect(saveThreadSummary.mock.calls[0][1]).toBe('acct-b');
  });

  // Breaks: switching to the same thread id in ANOTHER account keeps showing
  // the first account's cached summary (the effect did not re-run).
  it('reloads the cache when the owning account changes', async () => {
    const view = render(<ThreadSummary threadId="t-shared" emails={emails} accountId="acct-a" />);
    await settle();
    view.rerender(<ThreadSummary threadId="t-shared" emails={emails} accountId="acct-b" />);
    await settle();
    expect(getThreadSummary.mock.calls).toEqual([['t-shared', 'acct-a'], ['t-shared', 'acct-b']]);
  });

  // Breaks: the single-account path — no account known means the active one,
  // which main resolves when no id is sent.
  it('sends no account when none is known', async () => {
    render(<ThreadSummary threadId="t-shared" emails={emails} accountId={null} />);
    await settle();
    expect(getThreadSummary).toHaveBeenCalledExactlyOnceWith('t-shared', undefined);
  });
});
