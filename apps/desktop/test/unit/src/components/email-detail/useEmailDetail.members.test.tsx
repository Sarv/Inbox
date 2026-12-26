// @vitest-environment happy-dom
import type { EmailRecord } from '@sarvinbox/core';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmailDetailContext } from '../../../../../src/components/email-detail/types';
import { render, settle, type Mounted } from '../../../../helpers/render';

import { ELEVEN_AM, email, ME, TEN_AM } from './email-fixture';

/**
 * Which rows of the open thread the reading pane treats as the CONVERSATION.
 *
 * What breaks if this file goes red: the reading pane stops using the one
 * membership predicate main counts, drafts and schedules by. Then a draft that
 * came back from an IMAP sync tagged only with its provider Drafts path
 * (`|INBOX.Drafts|`) renders as a message the reader seems to have SENT, a
 * deleted draft reappears, a trashed copy shows as a live reply, the thread
 * header's count disagrees with the list row's "(N)", or the anchor card is an
 * undated row posing as the thread's first email.
 */

beforeEach(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    drafts: { findForThread: async () => ({ success: false }) },
    agent: { getProposals: async () => ({ success: true, data: [] }) },
    ai: { getFirstSplit: async () => ({ success: false }) },
  };
});

vi.mock('../../../../../src/services/ai-service', () => ({
  getDefaultProvider: () => null,
  getAIHealth: () => ({ healthy: true, reason: '' }),
  getCurrentUserEmail: (fallback: string) => fallback,
  buildPolishThreadContext: () => '',
  detectSignature: vi.fn(),
  makeAICompletion: vi.fn(),
  loadAIFeatures: () => [],
}));
vi.mock('../../../../../src/services/ai-features', () => ({
  // Chat view off, no AI: membership is all this file is about.
  isConversationModeEnabled: () => false,
  isAutoChatViewEnabled: () => false,
  isAutoChatExtractEnabled: () => false,
}));
vi.mock('../../../../../src/services/image-cache', () => ({
  populateCacheFromHtml: vi.fn(),
  resolveRefsInHtml: (html: string) => html,
  registerImage: vi.fn(),
}));
vi.mock('../../../../../src/utils/compose-attachments', () => ({
  loadEmailAttachments: async () => [],
}));

/** The account's folders, with the provider paths a Dovecot server uses. */
const FOLDERS = [
  { id: 'f1', path: 'INBOX', name: 'INBOX', specialUse: null },
  { id: 'f2', path: 'INBOX.Drafts', name: 'Drafts', specialUse: '\\Drafts' },
  { id: 'f3', path: 'INBOX.Sent', name: 'Sent', specialUse: '\\Sent' },
];

const A = email({ id: 'a', date: TEN_AM, tags: '|INBOX|read|', rawBody: '<p>one</p>', cleanBody: 'one' });
const B = email({
  id: 'b',
  date: ELEVEN_AM,
  fromAddress: 'bob@acme.example',
  tags: '|INBOX|read|',
  rawBody: '<p>two</p>',
  cleanBody: 'two',
});

const baseState = () => ({
  emails: [A, B],
  folders: FOLDERS,
  selectedFolderId: 'f1',
  selectedEmailId: 'b' as string | null,
  selectEmail: vi.fn(),
  threadEmails: [A, B] as EmailRecord[],
  loadingThread: false,
  markAsRead: vi.fn<(emailId: string, read: boolean) => Promise<void>>(async () => {}),
  deleteEmail: vi.fn(),
  archiveEmail: vi.fn(),
  bulkRemoveEmails: vi.fn(),
  moveToSpam: vi.fn(),
  moveFromSpam: vi.fn(),
  clearSelectedEmail: vi.fn(),
  manuallyMarkedUnreadId: null,
  openCompose: vi.fn(),
  editDraftInComposer: vi.fn(),
  searchResults: [],
  searchQuery: '',
  viewingAICategory: null,
  aiBoxActiveTab: null,
  setEmails: vi.fn(),
  fetchEmailBody: vi.fn(),
  loadingBodies: new Set<string>(),
  failedBodies: new Set<string>(),
  snoozeEmails: vi.fn(),
  unsnoozeEmails: vi.fn(),
  markAsStarred: vi.fn(),
  setEmailLabel: vi.fn(),
  restoreDraft: null,
  clearRestoreDraft: vi.fn(),
  pendingSend: [],
  viewAccountId: null,
  getNavigationThreads: () => [],
  _accountIdFor: () => undefined,
});
let state = baseState();

vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign(
    (select?: (s: typeof state) => unknown) => (select ? select(state) : state),
    {
      getState: () => state,
      setState: (patch: Partial<typeof state>) => {
        state = { ...state, ...patch };
      },
    },
  ),
}));

const { consumePendingFilterDraft } = await import('../../../../../src/utils/filter-draft-bridge');
const { useEmailDetail } = await import(
  '../../../../../src/components/email-detail/hooks/useEmailDetail'
);

let latest: EmailDetailContext | null = null;
function Harness({ autoMarkRead }: { autoMarkRead?: boolean } = {}) {
  latest = useEmailDetail({ autoMarkRead });
  return null;
}
const ctx = () => latest!;

let mounted: Mounted | undefined;
const mount = async (autoMarkRead?: boolean) => {
  mounted = render(<Harness autoMarkRead={autoMarkRead} />);
  for (let i = 0; i < 3; i++) await settle();
};
const idsOf = (rows: Array<{ id: string }>) => rows.map((row) => row.id);

beforeEach(() => {
  vi.useFakeTimers();
  state = baseState();
  latest = null;
});
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('useEmailDetail — unread-preserving review preview', () => {
  const unreadThread = () => {
    const rows = [A, B].map(row => ({ ...row, tags: '|INBOX|' }));
    state.emails = rows;
    state.threadEmails = rows;
  };

  it('opens and expands unread messages without automatically marking either the selected message or thread read', async () => {
    unreadThread();
    await mount(false);
    expect(ctx().mainEmailExpanded).toBe(true);
    expect(ctx().expandedThreads.has('b')).toBe(true);
    ctx().toggleThread('b');
    await settle();
    ctx().toggleThread('b');
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.markAsRead).not.toHaveBeenCalled();
    expect(state.threadEmails.every(row => row.tags === '|INBOX|')).toBe(true);
  });

  it('keeps ordinary reader automatic read behavior enabled by default', async () => {
    unreadThread();
    await mount();
    await vi.advanceTimersByTimeAsync(0);
    expect(new Set(state.markAsRead.mock.calls.map(([id]) => id))).toEqual(new Set(['a', 'b']));
    expect(state.markAsRead.mock.calls.every(([, read]) => read === true)).toBe(true);
  });

  // THE regression: the open card is the conversation's FIRST message. When a
  // later one was selected, that one was marked read a second time and the card
  // in front of the user stayed unread, here and on the server.
  it('marks the open card read when a later message is the selected one', async () => {
    unreadThread();
    // Mounted twice, as React does in development: the whole-thread pass is then
    // cancelled, and this effect alone has to do it.
    mounted = render(<StrictMode><Harness /></StrictMode>);
    for (let i = 0; i < 3; i++) await settle();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx().displayEmail?.id).toBe('a');
    expect(state.markAsRead.mock.calls.map(([id]) => id).sort()).toEqual(['a', 'b']);
  });

  // Breaks: a mail the user has just marked unread turns read again under their eyes.
  it('leaves the card alone that the user marked unread', async () => {
    unreadThread();
    state.manuallyMarkedUnreadId = 'a' as never;
    await mount();
    await vi.advanceTimersByTimeAsync(0);
    expect(new Set(state.markAsRead.mock.calls.map(([id]) => id))).toEqual(new Set(['b']));
  });

  it('cancels pending expanded-message and whole-thread read timers when switched into preview mode', async () => {
    unreadThread();
    await mount();
    mounted!.rerender(<Harness autoMarkRead={false} />);
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.markAsRead).not.toHaveBeenCalled();
  });

  it('stops automatic read batches already awaiting a flag update when preview mode is enabled', async () => {
    unreadThread();
    const pending: Array<() => void> = [];
    state.markAsRead.mockImplementation(() => new Promise<void>(resolve => { pending.push(resolve); }));
    await mount();
    vi.advanceTimersByTime(0);
    const started = state.markAsRead.mock.calls.length;
    expect(started).toBeGreaterThan(0);
    mounted!.rerender(<Harness autoMarkRead={false} />);
    await settle();
    pending.forEach(resolve => resolve());
    await settle();
    expect(state.markAsRead).toHaveBeenCalledTimes(started);
  });

  it('preserves unread state when the thread finishes loading after the preview opens', async () => {
    unreadThread();
    state.loadingThread = true;
    await mount(false);
    state.loadingThread = false;
    mounted!.rerender(<Harness autoMarkRead={false} />);
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.markAsRead).not.toHaveBeenCalled();
    expect(idsOf(ctx().threadEmails)).toEqual(['a', 'b']);
  });

  it('still permits an explicit user mark-read action in preview mode', async () => {
    unreadThread();
    await mount(false);
    await ctx().handleMarkRead();
    expect(state.markAsRead).toHaveBeenCalledWith('a', true);
    expect(state.markAsRead).toHaveBeenCalledWith('b', true);
  });
});

describe('useEmailDetail — "Filter messages like this"', () => {
  // THE regression of FILTER-SAVED-IN-WRONG-ACCOUNT: from mail of another account in
  // All Inboxes the filter was made for the active one, where that mail never comes.
  it.each([['home', 'home'], [undefined, 'work']])('makes it for the account the mail is in (%s)', async (accountId, expected) => {
    Object.assign(state, { activeAccountId: 'work' });
    await mount();
    ctx().handleFilterLikeThis({ ...B, accountId });
    expect(consumePendingFilterDraft()).toMatchObject({ name: `From ${B.fromAddress}`, accountId: expected });
    ctx().handleFilterLikeThis({ ...B, fromAddress: '' });
    expect(consumePendingFilterDraft()).toBeNull();
  });
});

describe('useEmailDetail — the conversation is its members', () => {
  // THE regression: an IMAP-synced draft carries only its folder path, and
  // only the account's folder roles say `INBOX.Drafts` is a Drafts folder.
  it('leaves a provider-path draft out of the conversation', async () => {
    const draft = email({ id: 'd', date: ELEVEN_AM + 60, fromAddress: ME, tags: '|INBOX.Drafts|', rawBody: '<p>draft</p>' });
    state.threadEmails = [A, B, draft];
    await mount();
    expect(idsOf(ctx().threadEmails)).toEqual(['a', 'b']);
    expect(ctx().threadMessageTotal).toBe(2);
  });

  // Deleting a draft used to MAKE IT APPEAR: in Trash it was no longer a live
  // draft and fell through the filter as an ordinary message.
  it('leaves a deleted draft out, and a Trash copy of a message too', async () => {
    const trashedDraft = email({ id: 'd', date: ELEVEN_AM + 60, tags: '|Trash|draft|', rawBody: '<p>x</p>' });
    const trashedCopy = email({ id: 't', date: ELEVEN_AM + 120, tags: '|[Gmail]/Trash|', rawBody: '<p>y</p>' });
    state.threadEmails = [A, B, trashedDraft, trashedCopy];
    await mount();
    expect(idsOf(ctx().threadEmails)).toEqual(['a', 'b']);
  });

  // A sent copy with a stale `|draft|` tag in the account's own Sent path is
  // the reader's reply — hiding it erases their side of the conversation.
  it('keeps a sent copy in the account’s Sent path that still carries a draft tag', async () => {
    const sent = email({ id: 's', date: ELEVEN_AM + 60, fromAddress: ME, tags: '|INBOX.Sent|draft|', rawBody: '<p>sent</p>' });
    state.threadEmails = [A, B, sent];
    await mount();
    expect(idsOf(ctx().threadEmails)).toEqual(['a', 'b', 's']);
  });

  // The anchor card is the FIRST member in the one conversation order — an
  // undated row (date 0) sorted first under `a.date - b.date` and became the
  // card, while main's "first email" was the earliest dated one.
  it('anchors the card on the first member, never an undated row', async () => {
    const undated = email({ id: 'u', date: 0, tags: '|INBOX|read|', rawBody: '<p>?</p>' });
    state.threadEmails = [undated, A, B];
    await mount();
    expect(ctx().displayEmail?.id).toBe('a');
  });

  // Reply (the default target) must answer the NEWEST message in the same one
  // order as the card. Two members at the same second: a `b.date - a.date`
  // sort kept input order, so the reply target was the card itself — Reply
  // answered the first email.
  it('replies to the newest member, not the card, for a same-second pair', async () => {
    const first = email({ id: 'p', date: TEN_AM, tags: '|INBOX|read|', rawBody: '<p>1</p>' });
    const second = email({ id: 'q', date: TEN_AM, tags: '|INBOX|read|', rawBody: '<p>2</p>' });
    state.emails = [first, second];
    state.selectedEmailId = 'q';
    state.threadEmails = [first, second];
    await mount();
    expect(ctx().displayEmail?.id).toBe('p');
    ctx().handleReply();
    await settle();
    expect(ctx().replyingToEmail?.id).toBe('q');
  });

  // An undated row (no/unparseable Date:) is never the reply target over a
  // dated one — with `b.date - a.date` a null date made the comparator NaN.
  it('never makes an undated row the reply target', async () => {
    const undated = email({ id: 'u', date: 0, tags: '|INBOX|read|', rawBody: '<p>?</p>' });
    state.threadEmails = [A, undated, B];
    await mount();
    ctx().handleReply();
    await settle();
    expect(ctx().replyingToEmail?.id).toBe('b');
  });

  // The auto-expand anchor is the CARD. With a separate date sort an undated
  // unread row sorted first and was taken for the anchor: a READ card opened
  // expanded, and the unread undated row — rendered LAST — was never
  // expanded or scrolled to, so the reader could miss an unread message.
  it('auto-expands an unread undated row and keeps a read card collapsed', async () => {
    const undatedUnread = email({ id: 'u', date: 0, tags: '|INBOX|', rawBody: '<p>?</p>' });
    const unreadB = { ...B, tags: '|INBOX|' };
    state.emails = [A, unreadB, undatedUnread];
    state.threadEmails = [undatedUnread, A, unreadB];
    await mount();
    expect(ctx().displayEmail?.id).toBe('a');
    expect(ctx().mainEmailExpanded).toBe(false);
    expect([...ctx().expandedThreads].sort()).toEqual(['b', 'u']);
  });

  // All read: the newest DATED member other than the card is expanded — not
  // an undated row that merely sorts last.
  it('expands the newest dated member when the whole thread is read', async () => {
    const undated = email({ id: 'u', date: 0, tags: '|INBOX|read|', rawBody: '<p>?</p>' });
    state.threadEmails = [undated, A, B];
    await mount();
    expect(ctx().mainEmailExpanded).toBe(false);
    expect([...ctx().expandedThreads]).toEqual(['b']);
  });

  // The card is the only dated member: the newest dated member IS the card,
  // so the expand target is the last card ThreadList renders (the undated
  // row) — not the card's own id, which would leave every card collapsed.
  it('expands the last rendered card when the card is the only dated member', async () => {
    const undated = email({ id: 'u', date: 0, tags: '|INBOX|read|', rawBody: '<p>?</p>' });
    state.emails = [A, undated];
    state.selectedEmailId = 'a';
    state.threadEmails = [undated, A];
    await mount();
    expect(ctx().displayEmail?.id).toBe('a');
    expect([...ctx().expandedThreads]).toEqual(['u']);
  });

  // A thread that is ALL junk (the reader is in Spam) is still a conversation.
  it('shows an all-junk thread rather than an empty one', async () => {
    const spamA = email({ id: 'sa', date: TEN_AM, tags: '|Spam|', rawBody: '<p>1</p>' });
    const spamB = email({ id: 'sb', date: ELEVEN_AM, tags: '|Spam|', rawBody: '<p>2</p>' });
    state.emails = [spamA, spamB];
    state.selectedEmailId = 'sb';
    state.threadEmails = [spamA, spamB];
    await mount();
    expect(idsOf(ctx().threadEmails)).toEqual(['sa', 'sb']);
  });
});

describe('useEmailDetail — scrolling the expanded card into view', () => {
  /** A thread card as ThreadList renders it, recording every scroll it is asked for. */
  const plantCard = (emailId: string) => {
    const card = document.createElement('div');
    card.id = `thread-${emailId}`;
    const scrolls = vi.fn();
    card.scrollIntoView = scrolls;
    document.body.appendChild(card);
    return scrolls;
  };
  afterEach(() => {
    document.querySelectorAll('[id^="thread-"]').forEach((card) => card.remove());
  });

  // Opening a read thread must still bring its newest message into view.
  it('scrolls to the newest message of a read thread once its card has rendered', async () => {
    const scrolls = plantCard('b');
    await mount();
    expect(scrolls).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(scrolls).toHaveBeenCalledExactlyOnceWith({ behavior: 'smooth', block: 'center' });
  });

  // Opening a thread with unread replies must bring the first unread one into view.
  it('scrolls to the first unread message of a thread', async () => {
    const unreadB = { ...B, tags: '|INBOX|' };
    state.emails = [A, unreadB];
    state.threadEmails = [A, unreadB];
    const scrolls = plantCard('b');
    await mount();
    vi.advanceTimersByTime(100);
    expect(scrolls).toHaveBeenCalledExactlyOnceWith({ behavior: 'smooth', block: 'center' });
  });

  // THE regression of MAIL-07: with every message unread the view jumped to the
  // second one. The first stood above the window and was marked read unseen.
  it('stays at the top when the first message is unread too', async () => {
    const all = [A, B].map((row) => ({ ...row, tags: '|INBOX|' }));
    state.emails = all;
    state.threadEmails = all;
    const scrolls = plantCard('b');
    await mount();
    vi.advanceTimersByTime(1_000);
    expect(scrolls).not.toHaveBeenCalled();
    // Both are open to read, the first one on screen.
    expect(ctx().mainEmailExpanded).toBe(true);
    expect([...ctx().expandedThreads]).toEqual(['b']);
  });

  // THE regression of MAIL-V-01: a message taller than the window was centred, so
  // its text filled the window and who wrote it, and when, stood above. One that
  // fits stays in the middle.
  it.each([[900, 'start'], [600, 'center'], [200, 'center']])('shows a message %s px high from its %s in a pane of 600', async (height, block) => {
    const pane = document.createElement('div');
    pane.setAttribute('data-email-detail-scroll', '');
    Object.defineProperty(pane, 'clientHeight', { value: 600 });
    document.body.append(pane);
    const scrolls = plantCard('b');
    const card = document.getElementById('thread-b')!;
    Object.defineProperty(card, 'offsetHeight', { value: height });
    pane.append(card);
    await mount();
    vi.advanceTimersByTime(100);
    pane.remove();
    expect(scrolls).toHaveBeenCalledExactlyOnceWith({ behavior: 'smooth', block });
  });

  // A reply that folds into the open thread must be scrolled to, or it lands
  // collapsed below the fold and the reader never sees it arrive.
  it('scrolls to a message that folds into the open thread', async () => {
    await mount();
    vi.advanceTimersByTime(100);
    const C = email({ id: 'c', date: ELEVEN_AM + 60, tags: '|INBOX|read|', rawBody: '<p>three</p>' });
    const scrolls = plantCard('c');
    state.threadEmails = [A, B, C];
    mounted!.rerender(<Harness />);
    await settle();
    vi.advanceTimersByTime(100);
    expect(scrolls).toHaveBeenCalledExactlyOnceWith({ behavior: 'smooth', block: 'center' });
  });

  // THE regression (main's CI, PR #54): the 100 ms scroll outlived the pane.
  // Fired after a test file's DOM was torn down, it threw "document is not
  // defined" and failed a run in which every assertion had passed; in the app
  // it scrolled a pane that was no longer there.
  it('drops the pending scroll when the pane closes first', async () => {
    const scrolls = plantCard('b');
    await mount();
    mounted!.unmount();
    mounted = undefined;
    vi.advanceTimersByTime(1_000);
    expect(scrolls).not.toHaveBeenCalled();
  });

  // Same leak, the folded-in-message path.
  it('drops the pending scroll to a folded-in message when the pane closes first', async () => {
    await mount();
    vi.advanceTimersByTime(100);
    const C = email({ id: 'c', date: ELEVEN_AM + 60, tags: '|INBOX|read|', rawBody: '<p>three</p>' });
    const scrolls = plantCard('c');
    state.threadEmails = [A, B, C];
    mounted!.rerender(<Harness />);
    await settle();
    mounted!.unmount();
    mounted = undefined;
    vi.advanceTimersByTime(1_000);
    expect(scrolls).not.toHaveBeenCalled();
  });
});
