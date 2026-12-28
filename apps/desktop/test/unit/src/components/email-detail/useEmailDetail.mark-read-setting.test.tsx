// @vitest-environment happy-dom
import type { EmailRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmailDetailContext } from '../../../../../src/components/email-detail/types';
import { SETTINGS_KEY, SETTINGS_WRITTEN_EVENT } from '../../../../../src/config/inbox-types';
import { saveSettingsPatch } from '../../../../../src/utils/app-settings';
import { act, cleanup, render, settle } from '../../../../helpers/render';

import { email, ELEVEN_AM, TEN_AM } from './email-fixture';
import { readerStoreState, type ReaderStoreState } from './reader-store-fixture';

/**
 * Settings → General, "Mark mail as read when I open it".
 *
 * What breaks if this file goes red: the setting goes back to doing nothing
 * (it was stored as a number of seconds that nobody read), so mail a user keeps
 * unread on purpose is marked read here AND on the mail server.
 */
vi.mock('../../../../../src/services/ai-service', () => ({
  getDefaultProvider: () => null,
  getCurrentUserEmail: (fallback: string) => fallback,
  buildPolishThreadContext: () => '',
  detectSignature: vi.fn(),
}));
vi.mock('../../../../../src/services/ai-features', () => ({
  isConversationModeEnabled: () => false,
  isAutoChatViewEnabled: () => false,
}));

let state: ReaderStoreState;
type Patch = Partial<ReaderStoreState>;
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign(
    (select?: (s: ReaderStoreState) => unknown) => (select ? select(state) : state),
    {
      getState: () => state,
      setState: (patch: Patch | ((s: ReaderStoreState) => Patch)) => {
        state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
      },
    },
  ),
}));

const { useEmailDetail } = await import('../../../../../src/components/email-detail/hooks/useEmailDetail');

/** An unread conversation of two, the second one opened: both effects that mark mail read have work to do. */
const A = email({ id: 'a', date: TEN_AM, tags: '|INBOX|', rawBody: '<p>one</p>', cleanBody: 'one' });
const B = email({ id: 'b', date: ELEVEN_AM, tags: '|INBOX|', rawBody: '<p>two</p>', cleanBody: 'two' });
const conversation = (rows: EmailRecord[]) => ({ ...readerStoreState(rows[rows.length - 1]), emails: rows, threadEmails: rows });

let ctx: EmailDetailContext | null = null;
function Harness() {
  ctx = useEmailDetail();
  return null;
}
const open = async (rows: EmailRecord[] = [A, B]) => {
  state = conversation(rows);
  const mounted = render(<Harness />);
  for (let i = 0; i < 3; i++) await settle();
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  return mounted;
};
/** What the store was told to mark read. It is the one path that also writes the flag to the server. */
const marked = () => [...new Set(state.markAsRead.mock.calls.filter(([, read]) => read === true).map(([id]) => id))].sort();
const store = (settings: Record<string, unknown> | string) =>
  localStorage.setItem(SETTINGS_KEY, typeof settings === 'string' ? settings : JSON.stringify(settings));

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    drafts: { findForThread: async () => ({ success: false }) },
    agent: { getProposals: async () => ({ success: true, data: [] }) },
    ai: { getFirstSplit: async () => ({ success: false }) },
  };
});
afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('opening unread mail', () => {
  // Breaks: a user who turned the setting off finds every opened mail marked
  // read anyway, by either of the two places that do it.
  it('leaves every message unread when the setting is off', async () => {
    store({ markReadOnOpen: false });
    await open();
    ctx!.toggleThread('b');
    ctx!.toggleThread('b');
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(state.markAsRead).not.toHaveBeenCalled();
  });

  // Breaks: "Never", which an older version offered, stays without effect
  // after the update.
  it('honours "Never" as an older version stored it', async () => {
    store({ markAsReadDelay: -1 });
    await open();
    expect(state.markAsRead).not.toHaveBeenCalled();
  });

  // Breaks: an update changes what everybody has today. The old choices of
  // seconds always acted at once, and so did a settings file that cannot be read.
  it.each([
    ['nothing stored', null],
    ['the old default of 3 seconds', { markAsReadDelay: 3 }],
    ['the old "Immediately"', { markAsReadDelay: 0 }],
    ['the switch on', { markReadOnOpen: true, markAsReadDelay: -1 }],
    ['settings that cannot be read', '{"broken'],
  ])('marks the conversation read at once with %s', async (_case, stored) => {
    if (stored) store(stored);
    await open();
    expect(marked()).toEqual(['a', 'b']);
  });

  // Breaks: with the setting off there is no way left to mark mail read.
  it('still marks read when the user asks for it', async () => {
    store({ markReadOnOpen: false });
    await open();
    await act(async () => { await ctx!.handleMarkRead(); });
    expect(marked()).toEqual(['a', 'b']);
  });

  // Breaks: turning the setting off counts only after a restart, or never in a
  // message window, which hears of it as another window's write.
  it.each(['this window', 'another window'])('follows a change made in %s while a message is open', async (where) => {
    store({ markReadOnOpen: true });
    const read = [A, B].map((row) => ({ ...row, tags: '|INBOX|read|' }));
    const mounted = await open(read);
    expect(state.markAsRead).not.toHaveBeenCalled();

    expect(saveSettingsPatch({ markReadOnOpen: false })).toBe(true);
    act(() => {
      window.dispatchEvent(where === 'this window'
        ? new Event(SETTINGS_WRITTEN_EVENT)
        : new StorageEvent('storage', { key: SETTINGS_KEY }));
    });
    const next = [email({ id: 'c', threadId: 't2', tags: '|INBOX|', rawBody: '<p>three</p>', cleanBody: 'three' })];
    state = conversation(next);
    mounted.rerender(<Harness />);
    for (let i = 0; i < 3; i++) await settle();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(state.markAsRead).not.toHaveBeenCalled();
  });

  // Breaks: a write of another key makes the reader look its setting up again
  // for nothing, or a write it must see is taken for somebody else's.
  it('ignores another key\'s write from another window, and hears a cleared store', async () => {
    store({ markReadOnOpen: false });
    const mounted = await open([{ ...B, tags: '|INBOX|read|' }]);
    store({ markReadOnOpen: true });
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'something-else' })); });
    state = conversation([B]);
    mounted.rerender(<Harness />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(state.markAsRead).not.toHaveBeenCalled();
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: null })); });
    mounted.rerender(<Harness />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(marked()).toEqual(['b']);
  });
});
