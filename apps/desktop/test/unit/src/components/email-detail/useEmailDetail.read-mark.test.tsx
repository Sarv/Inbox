// @vitest-environment happy-dom
import type { EmailRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmailDetailContext } from '../../../../../src/components/email-detail/types';
import { act, cleanup, render, settle, type Mounted } from '../../../../helpers/render';

import { email, ELEVEN_AM, TEN_AM } from './email-fixture';
import { readerStoreState, type ReaderStoreState } from './reader-store-fixture';

/**
 * One opening, one read mark.
 *
 * What breaks if this file goes red: a mail the user marks unread on the phone
 * is marked read again by the computer it is open on, or every opened mail is
 * reported to the server twice.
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
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign(
    (select?: (s: ReaderStoreState) => unknown) => (select ? select(state) : state),
    { getState: () => state, setState: (patch: Partial<ReaderStoreState>) => { state = { ...state, ...patch }; } },
  ),
}));

const { useEmailDetail } = await import('../../../../../src/components/email-detail/hooks/useEmailDetail');

const UNREAD = '|INBOX|';
const READ = '|INBOX|read|';
const mail = (id: string, date: number, tags = UNREAD, threadId = 't1') =>
  email({ id, date, tags, threadId, rawBody: `<p>${id}</p>`, cleanBody: id });

let mounted: Mounted;
let ctx: EmailDetailContext;
function Harness() {
  ctx = useEmailDetail()!;
  return null;
}
/** What the database says, by id: the store's rows can be behind it. */
let database: Record<string, string>;
/** The answers the database still owes, in the order they were asked for. */
let answers: Array<(stored: boolean) => void>;

const rows = (change: (row: EmailRecord) => EmailRecord) => {
  state = { ...state, emails: state.emails.map(change), threadEmails: state.threadEmails.map(change) };
};
const tag = (id: string, tags: string) => rows((row) => (row.id === id ? { ...row, tags } : row));
/** Drawn, its timers run, and drawn again: a mark changes the rows on screen. */
const pass = async () => {
  for (let round = 0; round < 3; round++) {
    mounted.rerender(<Harness />);
    for (let i = 0; i < 3; i++) await settle();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  }
};
/** Another device changed the flag: the database first, then the open list. */
const elsewhere = async (id: string, tags: string) => { database[id] = tags; tag(id, tags); await pass(); };
const answer = async (stored: boolean) => { await act(async () => { answers.splice(0).forEach((done) => done(stored)); }); await pass(); };
const marksOf = (id: string) => state.markAsRead.mock.calls.filter(([row, read]) => row === id && read === true).length;

const open = async (thread: EmailRecord[], selected = thread[thread.length - 1]) => {
  state = {
    ...readerStoreState(selected),
    emails: thread,
    threadEmails: thread,
    applyPersistedTags: vi.fn(tag),
    // As the store does it: the row turns at once, the database answers later,
    // and a refusal turns the row back.
    markAsRead: vi.fn((async (id: string, read: boolean) => {
      tag(id, read ? READ : UNREAD);
      const stored = new Promise<boolean>((resolve) => answers.push((ok) => {
        if (ok) database[id] = read ? READ : UNREAD; else tag(id, UNREAD);
        resolve(ok);
      }));
      return { stored };
    }) as never),
  } as unknown as ReaderStoreState;
  database = Object.fromEntries(thread.map((row) => [row.id, row.tags ?? '']));
  mounted = render(<Harness />);
  await pass();
};

const openAnotherAndBack = async () => {
  const other = mail('z', TEN_AM, READ, 't2');
  const [a] = state.threadEmails;
  state = { ...state, selectedEmailId: 'z', emails: [a, other], threadEmails: [other] };
  await pass();
  state = { ...state, selectedEmailId: 'a', threadEmails: [a] };
  await pass();
};

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  answers = [];
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    drafts: { findForThread: async () => ({ success: false }) },
    agent: { getProposals: async () => ({ success: true, data: [] }) },
    ai: { getFirstSplit: async () => ({ success: false }) },
    emails: { get: vi.fn(async (id: string) => ({ success: true, data: { id, tags: database[id] } })) },
  };
});
afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('the read mark of an opened mail', () => {
  // Breaks: the user marks a mail unread on the phone to deal with it later, and
  // the computer it is still open on marks it read again a few seconds later.
  it('is not repeated when another device takes it away', async () => {
    await open([mail('a', TEN_AM)]);
    await answer(true);
    expect(marksOf('a')).toBe(1);
    await elsewhere('a', UNREAD);
    await elsewhere('a', UNREAD);
    expect(marksOf('a')).toBe(1);
    expect(state.threadEmails[0].tags).toBe(UNREAD);
  });

  // Breaks: the same for a mail that was read already when it was opened.
  it('is not made for an open mail that turns unread on another device', async () => {
    await open([mail('a', TEN_AM, READ), mail('b', ELEVEN_AM, READ)]);
    await elsewhere('b', UNREAD);
    expect(state.markAsRead).not.toHaveBeenCalled();
  });

  // Breaks: two effects ask while the first write is running, and the server
  // hears "read" twice for every mail that opens after Delete or Archive.
  it('is asked for once while the first one is still being stored', async () => {
    await open([mail('a', TEN_AM), mail('b', ELEVEN_AM)]);
    // A list read just before the mark was stored brings both back as unread.
    tag('a', UNREAD);
    tag('b', UNREAD);
    await pass();
    await answer(true);
    expect([marksOf('a'), marksOf('b')]).toEqual([1, 1]);
    // What was stored is shown again.
    expect(state.threadEmails.map((row) => row.tags)).toEqual([READ, READ]);
  });

  // Breaks: a mark that can never be stored is tried for as long as the mail is
  // open; or one busy moment of the database leaves the mail unread for good.
  it('is not repeated after it failed, until the mail is opened again', async () => {
    await open([mail('a', TEN_AM)]);
    await answer(false);
    await answer(false);
    expect(marksOf('a')).toBe(1);
    expect(state.threadEmails[0].tags).toBe(UNREAD);
    await openAnotherAndBack();
    expect(marksOf('a')).toBe(2);
  });

  // Breaks: a mail marked unread elsewhere can never be read here again.
  it('is made again for the next opening', async () => {
    await open([mail('a', TEN_AM)]);
    await answer(true);
    await elsewhere('a', UNREAD);
    await openAnotherAndBack();
    expect(marksOf('a')).toBe(2);
  });

  // Breaks: closing a message and opening it again in the conversation leaves
  // it unread although it is in front of the user.
  it('is made again for a message the user opens by hand', async () => {
    await open([mail('a', TEN_AM), mail('b', ELEVEN_AM)]);
    await answer(true);
    for (const [id, toggle] of [['b', () => ctx.toggleThread('b')], ['a', () => ctx.setMainEmailExpanded(!ctx.mainEmailExpanded)]] as const) {
      await elsewhere(id, UNREAD);
      act(toggle);
      await pass();
      expect(marksOf(id)).toBe(1);
      act(toggle);
      await pass();
      expect(marksOf(id)).toBe(2);
      await answer(true);
    }
  });

  // Breaks: a late answer about a mail the user has left marks it, or changes
  // its row, behind their back.
  it('is not repeated after the user went on, or kept the mail unread', async () => {
    await open([mail('a', TEN_AM)]);
    tag('a', UNREAD);
    await pass();
    state = { ...state, manuallyMarkedUnreadId: 'a' as never };
    await answer(true);
    expect(marksOf('a')).toBe(1);
    expect(state.threadEmails[0].tags).toBe(UNREAD);
    expect(window.electronAPI.emails.get).not.toHaveBeenCalled();
  });

  // Breaks: an unreadable database is taken for "unread" and the mail is marked again.
  it('is left as it is when the stored mail cannot be looked up', async () => {
    window.electronAPI.emails.get = vi.fn(async () => { throw new Error('locked'); });
    await open([mail('a', TEN_AM)]);
    await answer(true);
    tag('a', UNREAD);
    await pass();
    expect(marksOf('a')).toBe(1);
  });
});
