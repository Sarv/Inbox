// @vitest-environment happy-dom
import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: a thread summary is read from, or cached
// into, the wrong account. The cache is keyed by thread id, which every
// account that received the conversation shares; All Inboxes shows other
// accounts' threads. The component used to send only the thread id, so main
// always used the ACTIVE account — showing its summary on another account's
// thread, and storing another account's summary in it.

const generate = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/services/ai-service', () => ({
  generateThreadSummary: generate,
  isThreadSummariesEnabled: () => true,
  getDefaultProvider: () => ({ model: 'test-model' }),
  getCurrentUserEmail: () => '',
}));
vi.mock('../../../../src/components/email-detail/chat-message-adapter', () => ({
  chatMessagesFromThread: () => [],
  toEpochSeconds: (value: number) => value,
}));

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { ThreadSummary } from '../../../../src/components/ThreadSummary';
import { cleanup, render } from '../../../helpers/render';

const getThreadSummary = vi.fn();
const saveThreadSummary = vi.fn();
const emails = [
  { id: 'e1', subject: 'S', fromAddress: 'a@x.test', toAddress: 'b@x.test', date: 1, cleanBody: 'one' },
  { id: 'e2', subject: 'S', fromAddress: 'b@x.test', toAddress: 'a@x.test', date: 2, cleanBody: 'two' },
] as never[];

const WRITTEN = { summary: 'S', keyPoints: ['k'], participants: ['p'], confidence: 0.9 };
const press = async (view: { container: HTMLElement }, label: string) => {
  await act(async () => { [...view.container.querySelectorAll('button')].find((b) => b.textContent?.includes(label))!.click(); });
};

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

beforeEach(() => {
  generate.mockReset().mockResolvedValue(WRITTEN);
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

describe('ThreadSummary — what the reader is told', () => {
  // Breaks: "Regenerate" fails (no connection, no credit) and nothing on screen says so: the
  // old text looks like the new one.
  it.each([['no answer', () => null], ['a thrown failure', () => { throw new Error('SENTINEL mail text'); }]])(
    'says beside Regenerate that it failed (%s), and keeps the earlier summary', async (_how, outcome) => {
      const view = render(<ThreadSummary threadId="t" emails={emails} />);
      await settle();
      await press(view, 'Summarize');
      await settle();
      generate.mockImplementationOnce(async () => outcome());
      await press(view, 'Regenerate');
      await settle();
      expect(view.container.querySelector('[role="alert"]')?.textContent).toBe('The summary could not be written. Try again. The summary above is the earlier one.');
      expect(view.container.querySelector('p')?.textContent).toBe('S');
      // The message goes when it works again.
      generate.mockResolvedValueOnce({ ...WRITTEN, summary: 'New' });
      await press(view, 'Regenerate');
      await settle();
      expect(view.container.querySelector('[role="alert"]')).toBeNull();
      expect(view.container.textContent).toContain('New');
    });

  it('says it beside Summarize too', async () => {
    generate.mockResolvedValueOnce(null);
    const view = render(<ThreadSummary threadId="t" emails={emails} />);
    await settle();
    await press(view, 'Summarize');
    await settle();
    expect(view.container.querySelector('[role="alert"]')?.textContent).toBe('The summary could not be written. Try again.');
  });

  // Breaks: a good summary is on screen with "could not be written" beside it, because only
  // keeping it for the next time failed.
  it('is not a failure when the summary could not be kept', async () => {
    saveThreadSummary.mockRejectedValue(new Error('locked'));
    const view = render(<ThreadSummary threadId="t" emails={emails} />);
    await settle();
    await press(view, 'Summarize');
    await settle();
    expect(view.container.textContent).toContain('S');
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
  });

  // Breaks: the reader opens the next conversation and reads the summary of the last one
  // under "AI Summary".
  it('never shows the summary of another conversation', async () => {
    let finish!: (value: unknown) => void;
    const view = render(<ThreadSummary threadId="t-one" emails={emails} />);
    await settle();
    generate.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await press(view, 'Summarize');
    view.rerender(<ThreadSummary threadId="t-two" emails={emails} />);
    await settle();
    await act(async () => { finish({ ...WRITTEN, summary: 'About the first' }); });
    await settle();
    expect(view.container.textContent).toBe('Summarize Conversation');
    // It is kept for the conversation it is about.
    expect(saveThreadSummary.mock.calls[0][0]).toMatchObject({ threadId: 't-one', summary: 'About the first' });
  });

  // Breaks: what an extension or the AI threw, which can quote the mail, is written to app.log.
  it('logs a failure without its words', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    getThreadSummary.mockRejectedValue(new Error('SENTINEL cached'));
    (window as unknown as { electronAPI: { extensions: { invoke: unknown } } }).electronAPI.extensions.invoke = vi.fn(async () => { throw new Error('SENTINEL extension'); });
    generate.mockRejectedValue(new Error('SENTINEL provider'));
    const view = render(<ThreadSummary threadId="t" emails={emails} />);
    await settle();
    await press(view, 'Summarize');
    await settle();
    const written = JSON.stringify(logs.lines);
    logs.stop();
    expect(written).toContain('failed to generate');
    expect(written).not.toContain('SENTINEL');
  });
});
