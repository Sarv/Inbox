// @vitest-environment happy-dom
// First: makes happy-dom faithful enough for the real DOMPurify (see the helper).
import '../../../../helpers/dompurify-dom';

import type { EmailRecord } from '@sarvinbox/core';
import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../../../packages/core/src/test-support/log-capture';
import type { EmailReaderOptions } from '../../../../../src/components/email-detail/reader-options';
import type { EmailDetailContext } from '../../../../../src/components/email-detail/types';
import { endWalk, noteOpened, pickMail, readOn } from '../../../../../src/store/reader-walk';
import { answerForPopupDrafts } from '../../../../../src/utils/popup-draft';
import { act, render, settle, typeInto, type Mounted } from '../../../../helpers/render';

import { ELEVEN_AM, email, TEN_AM } from './email-fixture';

/**
 * The reading pane's inline composers and the drafts they are seeded with.
 *
 * What breaks if this file goes red: a draft opens in a composer it was not
 * written for, or loses the composer it WAS written for. A seed — what Undo
 * send restored, or the draft auto-opened for the thread — carries one
 * message's recipients and the Message-ID of the stored draft its composer
 * replaces on save and deletes on send or discard. Handed to another message's
 * composer, the reply goes to the wrong people; dropped on the way back to its
 * own message, the reply writes a second draft and the first stays in Drafts
 * after the send. The forward's seed was never cleared at all: after one Undo
 * send, every later forward opened on those recipients. The chat view's hover
 * icons put every bubble's Reply one click away, so "a composer pointed at
 * another message" is now the common case.
 */

/** What the IPC bridge answers: by default no stored draft and no AI proposal,
 *  so nothing opens a composer by itself. A test may put one in. */
const bridge = {
  storedDraft: null as Record<string, unknown> | null,
  proposals: [] as Record<string, unknown>[],
};
beforeEach(() => {
  bridge.storedDraft = null;
  bridge.proposals = [];
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    drafts: {
      findForThread: async () =>
        bridge.storedDraft ? { success: true, data: bridge.storedDraft } : { success: false },
    },
    agent: { getProposals: async () => ({ success: true, data: bridge.proposals }) },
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
  // Chat view off, no AI: the composers are all this file is about.
  isConversationModeEnabled: () => false,
  isAutoChatViewEnabled: () => false,
  isAutoChatExtractEnabled: () => false,
}));
vi.mock('../../../../../src/services/image-cache', () => ({
  populateCacheFromHtml: vi.fn(),
  resolveRefsInHtml: (html: string) => html,
  registerImage: vi.fn(),
}));
vi.mock('../../../../../src/utils/compose-attachments', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../../src/utils/compose-attachments')>(),
  loadEmailAttachments: async () => [],
}));

/** Read, bodied rows: no auto-read, no body fetch, no draft in the thread. */
const A = email({ id: 'a', date: TEN_AM, tags: '|read|', rawBody: '<p>one</p>', cleanBody: 'one' });
const B = email({
  id: 'b',
  date: ELEVEN_AM,
  fromAddress: 'bob@acme.example',
  fromName: 'Bob Ray',
  tags: '|read|',
  rawBody: '<p>two</p>',
  cleanBody: 'two',
});
/** A different conversation, to switch to. */
const OTHER = email({ id: 'other', threadId: 't2', date: ELEVEN_AM, tags: '|read|', rawBody: '<p>x</p>' });

type Restore = {
  isInline: boolean;
  mode: 'reply' | 'replyAll' | 'forward';
  replyToEmail: EmailRecord;
  to: string;
  cc: string;
  htmlContent: string;
  attachments: unknown[];
  draftMessageId: string;
  pgpUnlock?: { encrypt: boolean; sign: boolean };
};

const baseState = () => ({
  activeAccountId: 'work',
  threadAccountId: 'work' as string | null,
  accounts: [{ id: 'work', email: 'me@example.test' }],
  emails: [A, B, OTHER],
  folders: [],
  selectedFolderId: 'INBOX',
  selectedEmailId: 'b' as string | null,
  selectEmail: vi.fn(),
  threadEmails: [A, B] as EmailRecord[],
  loadingThread: false,
  markAsRead: vi.fn(async () => {}),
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
  restoreDraft: null as Restore | null,
  clearRestoreDraft: vi.fn(),
  pendingSend: [],
  viewAccountId: null as string | null,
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

const { clearActionNotice, useActionNoticeStore } = await import('../../../../../src/store/action-notice');
const { useEmailDetail } = await import(
  '../../../../../src/components/email-detail/hooks/useEmailDetail'
);

/** The hook, mounted: `ctx()` is the context from the latest render. */
let latest: EmailDetailContext | null = null;
let mountEditor = false;
let mountSavedEditor = false;
// Exercise the real autosave hook under the reader's conditional composer.
// Losing the reader context unmounts this editor and loses its live state.
const { useDraftAutosave } = await import('../../../../../src/hooks/useDraftAutosave');
const { useCompose } = await import('../../../../../src/components/useCompose');
function SavedEditorProbe() {
  const draft = latest?.inlineReplyDraft;
  const editor = useCompose({ initialDraft: draft });
  useDraftAutosave({ to: editor.to, cc: editor.cc, subject: editor.subject, body: editor.plainBody, htmlBody: editor.htmlBody,
    attachments: editor.attachments, initialDraftMessageId: draft?.draftMessageId, threadId: 't1', accountId: 'work' });
  return <textarea aria-label="Restored reply editor" value={editor.htmlBody} readOnly />;
}
function EditorProbe() {
  const [body, setBody] = useState('Opened draft');
  useDraftAutosave({
    to: 'bob@acme.example', subject: 'Re: Q3', body, htmlBody: `<p>${body}</p>`,
    initialDraftMessageId: '<editing@acme.example>', threadId: 't1', accountId: 'work',
  });
  return <textarea aria-label="Draft editor" value={body} onChange={event => setBody(event.target.value)} />;
}
function Harness({ options }: { options?: EmailReaderOptions } = {}) {
  latest = useEmailDetail(options);
  if (mountSavedEditor && latest?.showInlineReply) return <SavedEditorProbe key={latest.replyingToEmail?.id} />;
  return mountEditor && latest?.showInlineReply ? <EditorProbe key={latest.replyingToEmail?.id} /> : null;
}
const ctx = () => latest!;

/** `id` is open because the user clicked it in the list, or because Delete, Older or Newer went on to it. */
const opened = (id: string, how: 'picked' | 'went on') => {
  const open = () => noteOpened({ ...state, selectedEmailId: id } as never, { selectedEmailId: how === 'picked' ? null : 'before' }, () => null);
  if (how === 'picked') pickMail(open); else readOn(open);
  state.selectedEmailId = id;
};

let mounted: Mounted | undefined;
const mount = async () => {
  mounted = render(<Harness />);
  // The draft auto-open is a chain of IPC round trips (stored draft, then AI
  // proposals, then the draft's files); let every one of them land.
  for (let i = 0; i < 5; i++) await settle();
};
const rerender = async () => {
  mounted!.rerender(<Harness />);
  await settle();
};
/** Call a context handler the way a click does, and let React re-render. */
const run = (fn: () => void) => act(fn);

const restored = (mode: Restore['mode'], replyToEmail: EmailRecord): Restore => ({
  isInline: true,
  mode,
  replyToEmail,
  to: 'carol@acme.example',
  cc: '',
  htmlContent: '<p>What I had written</p>',
  attachments: [],
  draftMessageId: '<restored@acme.example>',
});

beforeEach(() => {
  vi.useFakeTimers(); // the composers' scroll-and-focus retries
  state = baseState();
  latest = null;
  mountEditor = false;
  mountSavedEditor = false;
});
afterEach(() => {
  endWalk();
  mounted?.unmount();
  mounted = undefined;
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('useEmailDetail — dashboard Reply all intent', () => {
  const options = (id = 1): EmailReaderOptions => ({ threadOnly: true, autoMarkRead: false,
    replyAllRequest: { id, accountId: 'work', emailId: 'b' } });
  const open = async (value = options()) => {
    state.viewAccountId = 'work';
    mounted = render(<Harness options={value} />);
    for (let i = 0; i < 5; i++) await settle();
  };

  it('opens the existing inline Reply all composer once without marking mail read or opening a second composer', async () => {
    await open();
    expect(ctx().showInlineReply).toBe(true);
    expect(ctx().inlineReplyMode).toBe('replyAll');
    expect(ctx().replyingToEmail?.id).toBe('b');
    expect(state.markAsRead).not.toHaveBeenCalled();
    expect(state.openCompose).not.toHaveBeenCalled();
    await run(() => ctx().handleCloseInlineReply());
    expect(ctx().showInlineReply).toBe(false);
    mounted!.rerender(<Harness options={options()} />); await settle();
    expect(ctx().showInlineReply).toBe(false);
    mounted!.rerender(<Harness options={options(2)} />); await settle();
    expect(ctx().showInlineReply).toBe(true);
    expect(ctx().inlineReplyMode).toBe('replyAll');
  });

  it('waits for the owning account and original body before seeding the quoted reply', async () => {
    state.threadAccountId = 'other';
    const middle = email({ ...A, id: 'unread-middle', messageId: '<unread-middle@example.test>', date: TEN_AM + 1800, tags: '|INBOX|' });
    state.threadEmails = [A, middle, { ...B, rawBody: '', cleanBody: '', hasBody: false }];
    state.emails = state.threadEmails;
    await open();
    expect(ctx().showInlineReply).toBe(false);
    state.threadAccountId = 'work';
    mounted!.rerender(<Harness options={options()} />); await settle();
    expect(ctx().showInlineReply).toBe(false);
    expect(ctx().expandedThreads.has(middle.id)).toBe(true);
    expect(ctx().expandedThreads.has('b')).toBe(false);
    expect(state.fetchEmailBody).toHaveBeenCalledWith('b');
    state.threadEmails = [A, { ...B, rawBody: '<p>Original full reply body</p>', cleanBody: 'Original full reply body', hasBody: true }];
    state.emails = state.threadEmails;
    mounted!.rerender(<Harness options={options()} />); await settle();
    expect(ctx().showInlineReply).toBe(true);
    expect(ctx().replyingToEmail?.rawBody).toBe('<p>Original full reply body</p>');
  });

  it('ignores an intent for another email selection even when its account matches', async () => {
    await open({ ...options(), replyAllRequest: { id: 1, accountId: 'work', emailId: 'other' } });
    expect(ctx().showInlineReply).toBe(false);
  });

  it('retains an existing saved draft while defaulting to Reply all', async () => {
    bridge.storedDraft = { messageId: '<saved@example.test>', toAddress: 'bob@acme.example', ccAddress: 'team@acme.example',
      subject: 'Re: Q3', rawBody: '<p>Previously written reply</p>', cleanBody: 'Previously written reply' };
    await open();
    expect(ctx().showInlineReply).toBe(true);
    expect(ctx().inlineReplyMode).toBe('replyAll');
    expect(ctx().inlineReplyDraft?.htmlContent).toContain('Previously written reply');
    expect(ctx().inlineReplyDraft?.draftMessageId).toBe('<saved@example.test>');
  });

  // Breaks (compose-5): a reopened reply is addressed to the last sender instead
  // of the people the user chose, its Bcc people are gone, and its formatting too.
  it('reopens a found draft with its own people and its formatting', async () => {
    bridge.storedDraft = { messageId: '<saved@example.test>', toAddress: 'chosen@acme.example', ccAddress: '', bccAddress: 'boss@acme.example', fromAddress: 'sales@acme.example',
      subject: '', contentType: 'html', rawBody: '<p>Hi <b>Bob</b></p>', cleanBody: 'Hi Bob' };
    await open();
    expect(ctx().inlineReplyDraft).toMatchObject({ to: 'chosen@acme.example', bcc: 'boss@acme.example', from: 'sales@acme.example', htmlContent: '<p>Hi <b>Bob</b></p>', subject: 'Re: Q3' });
  });

  // Breaks: as above, for a draft already loaded with its conversation, and for
  // one that stands alone and opens in the popup.
  it.each([['in its conversation', [A, B]], ['on its own', []]])('reopens a loaded draft %s with its Bcc people', async (_where, thread) => {
    const saved = email({ ...B, id: 'draft', messageId: '<draft@example.test>', tags: '|draft|', date: ELEVEN_AM + 60, toAddress: 'chosen@acme.example',
      bccAddress: 'boss@acme.example', fromAddress: 'sales@acme.example', contentType: 'html', rawBody: '<p>Hi <b>Bob</b></p>', cleanBody: 'Hi Bob' });
    state.threadEmails = [...thread, saved];
    state.emails = state.threadEmails;
    state.selectedEmailId = thread.length ? 'b' : 'draft';
    mounted = render(<Harness />);
    for (let i = 0; i < 5; i++) await settle();
    const reopened = thread.length ? ctx().inlineReplyDraft : state.editDraftInComposer.mock.calls[0]?.[0];
    expect(reopened).toMatchObject({ to: 'chosen@acme.example', bcc: 'boss@acme.example', from: 'sales@acme.example', htmlContent: '<p>Hi <b>Bob</b></p>', draftMessageId: '<draft@example.test>' });
  });

  it('waits for a delayed saved draft lookup rather than showing an empty composer that is later replaced', async () => {
    let finish!: (value: unknown) => void;
    mountSavedEditor = true;
    window.electronAPI.drafts.save = vi.fn(async () => ({ success: true, messageId: '<unexpected-save@example.test>' }));
    window.electronAPI.drafts.findForThread = vi.fn(() => new Promise(resolve => { finish = resolve; })) as typeof window.electronAPI.drafts.findForThread;
    await open();
    expect(ctx().showInlineReply).toBe(false);
    expect(mounted!.byLabel('Restored reply editor')).toBeNull();
    await act(async () => finish({ success: true, data: { messageId: '<delayed@example.test>', toAddress: 'bob@acme.example',
      subject: 'Re: Q3', rawBody: '<p>Keep this saved reply</p>' } }));
    for (let i = 0; i < 5; i++) await settle();
    expect(ctx().showInlineReply).toBe(true);
    expect(ctx().inlineReplyMode).toBe('replyAll');
    expect(ctx().inlineReplyDraft?.htmlContent).toContain('Keep this saved reply');
    expect(ctx().inlineReplyDraft?.draftMessageId).toBe('<delayed@example.test>');
    expect((mounted!.byLabel('Restored reply editor') as HTMLTextAreaElement).value).toContain('Keep this saved reply');
    await vi.advanceTimersByTimeAsync(10_001);
    expect(window.electronAPI.drafts.save).not.toHaveBeenCalled();
  });

  it('ignores a late draft from another account even when the email IDs are identical', async () => {
    let finish!: (value: unknown) => void;
    window.electronAPI.drafts.findForThread = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ success: false }) as typeof window.electronAPI.drafts.findForThread;
    await open();
    state.viewAccountId = 'other';
    state.threadAccountId = 'other';
    state.threadEmails = [{ ...B, accountId: 'other', rawBody: '<p>Other account original</p>' }];
    state.emails = state.threadEmails;
    mounted!.rerender(<Harness options={{ ...options(), replyAllRequest: { id: 2, accountId: 'other', emailId: 'b' } }} />);
    for (let i = 0; i < 5; i++) await settle();
    expect(ctx().showInlineReply).toBe(true);
    expect(ctx().replyingToEmail?.accountId).toBe('other');
    await act(async () => finish({ success: true, data: { messageId: '<wrong-account@example.test>', toAddress: 'old@example.test',
      subject: 'Old account draft', rawBody: '<p>Wrong account saved reply</p>' } }));
    for (let i = 0; i < 5; i++) await settle();
    expect(ctx().replyingToEmail?.accountId).toBe('other');
    expect(ctx().inlineReplyDraft).toBeUndefined();
  });

  it('ignores an old lookup after the same conversation loads a newer reply target', async () => {
    let finish!: (value: unknown) => void;
    window.electronAPI.drafts.findForThread = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ success: false }) as typeof window.electronAPI.drafts.findForThread;
    await open();
    const newest = email({ ...B, id: 'newest', messageId: '<newest@example.test>', date: ELEVEN_AM + 3600 });
    state.threadEmails = [A, B, newest];
    state.emails = state.threadEmails;
    mounted!.rerender(<Harness options={options()} />);
    for (let i = 0; i < 5; i++) await settle();
    expect(ctx().replyingToEmail?.id).toBe('newest');
    await act(async () => finish({ success: true, data: { messageId: '<old-draft@example.test>', toAddress: 'old@example.test',
      rawBody: '<p>Outdated lookup</p>' } }));
    for (let i = 0; i < 5; i++) await settle();
    expect(ctx().replyingToEmail?.id).toBe('newest');
    expect(ctx().inlineReplyDraft).toBeUndefined();
  });
});

describe('useEmailDetail — a saved draft beside another composer', () => {
  const SAVED = { messageId: '<saved@example.test>', toAddress: 'bob@acme.example', subject: 'Re: Q3', rawBody: '<p>Half a reply</p>', cleanBody: 'Half a reply' };
  type Compose = { isOpen: boolean; mode: string; replyToEmail?: EmailRecord | null; draft?: { threadId: string } };
  const withCompose = (compose: Compose) => { state = Object.assign(baseState(), { compose }); };

  // Breaks (W3): THE regression. The reply written in the popup is autosaved,
  // found again and opened a second time in the conversation, where it is sent
  // a second time or takes the keys.
  it.each([
    ['answers a message of it', { isOpen: true, mode: 'reply', replyToEmail: A }],
    ['edits a draft of it', { isOpen: true, mode: 'new', draft: { threadId: 't1' } }],
  ])('does not open while the popup %s', async (_what, compose) => {
    withCompose(compose);
    bridge.storedDraft = SAVED;
    await mount();
    expect(ctx().showInlineReply).toBe(false);
  });

  // Breaks: a popup on something else keeps a saved reply from ever showing.
  it.each([
    ['is closed', { isOpen: false, mode: 'reply', replyToEmail: A }],
    ['writes a new message', { isOpen: true, mode: 'new', replyToEmail: null }],
    ['answers another conversation', { isOpen: true, mode: 'reply', replyToEmail: OTHER }],
  ])('opens while the popup %s', async (_what, compose) => {
    withCompose(compose);
    bridge.storedDraft = SAVED;
    await mount();
    expect(ctx().inlineReplyDraft?.htmlContent).toContain('Half a reply');
  });

  // Breaks (W6): the reply box opens over the forward and takes the cursor: the
  // address typed for the forward lands in the reply. The reply must come back after.
  it('waits for a forward of the conversation and opens once that is closed', async () => {
    bridge.storedDraft = SAVED;
    await mount();
    expect(ctx().showInlineReply).toBe(true);
    await run(() => ctx().handleInlineForward(B));
    for (let i = 0; i < 5; i++) await settle();
    expect(ctx()).toMatchObject({ showInlineForward: true, showInlineReply: false });

    await run(() => ctx().handleCloseInlineForward());
    for (let i = 0; i < 5; i++) await settle();
    expect(ctx()).toMatchObject({ showInlineForward: false, showInlineReply: true });
    expect(ctx().inlineReplyDraft?.htmlContent).toContain('Half a reply');
  });

  // Breaks: a lookup that was under way when the forward opened still opens the box.
  it('does not open for a lookup that answers after the forward opened', async () => {
    let answer!: (value: unknown) => void;
    window.electronAPI.drafts.findForThread = vi.fn(() => new Promise((resolve) => { answer = resolve; })) as typeof window.electronAPI.drafts.findForThread;
    await mount();
    await run(() => ctx().handleInlineForward(B));
    await act(async () => answer({ success: true, data: SAVED }));
    for (let i = 0; i < 5; i++) await settle();
    expect(ctx()).toMatchObject({ showInlineForward: true, showInlineReply: false });
  });

  // Breaks: the reply just sent from the popup opens again under itself, from
  // its own draft: before the undo window is over, and in the minutes after it.
  it.each([
    ['while it is held for Undo', { pendingSend: { draftCleanup: { threadId: 't1' } } }],
    ['after it has gone', { sentThreadKeys: ['t1'] }],
  ])('does not bring back a reply sent %s', async (_when, over) => {
    state = Object.assign(baseState(), over);
    bridge.storedDraft = SAVED;
    await mount();
    expect(ctx().showInlineReply).toBe(false);
  });

  it('does not look for one because the message just sent has arrived', async () => {
    const own = email({ ...B, id: 'sent-1798050558438-abc123xyz', messageId: '<pending-1@local>', date: ELEVEN_AM + 60 });
    state.threadEmails = [A, B, own];
    state.emails = state.threadEmails;
    state.selectedEmailId = own.id;
    const find = vi.fn(async () => ({ success: true, data: SAVED }));
    window.electronAPI.drafts.findForThread = find as unknown as typeof window.electronAPI.drafts.findForThread;
    await mount();
    expect(find).not.toHaveBeenCalled();
    expect(ctx().showInlineReply).toBe(false);
  });
});

describe('useEmailDetail — the forward composer\'s seed', () => {
  it('opens the popup forward with the chosen original message\'s files and owning account', async () => {
    const original = email({
      ...A, hasAttachments: true, attachmentNames: '["letter.docx"]',
      attachmentSizes: '[14837]', accountId: 'original-account',
    } as Partial<EmailRecord> & { id: string; accountId: string });
    await mount();

    run(() => ctx().handleForward(original));

    expect(state.openCompose).toHaveBeenCalledWith('forward', expect.objectContaining({
      id: original.id, accountId: 'original-account', hasAttachments: true,
      attachmentNames: '["letter.docx"]', attachmentSizes: '[14837]',
    }));
  });

  // Precondition for the rest: Undo send reopens the forward with its draft.
  it('reopens a forward restored by Undo send with what was written', async () => {
    state.restoreDraft = restored('forward', A);
    await mount();
    expect(ctx().forwardingEmail?.id).toBe('a');
    expect(ctx().inlineForwardDraft?.to).toBe('carol@acme.example');
  });

  // Breaks: a reply or forward whose send was refused for a locked signing key
  // reopens without the unlock prompt (and with other encrypt/sign toggles);
  // an ordinary Undo restore must not gain one.
  it('hands a reply or forward refused for a locked key its unlock request, and an Undo restore none', async () => {
    state.restoreDraft = { ...restored('forward', A), pgpUnlock: { encrypt: true, sign: true } };
    await mount();
    expect(ctx().inlineForwardDraft?.pgpUnlock).toEqual({ encrypt: true, sign: true });
    mounted!.unmount();

    state = { ...baseState(), restoreDraft: { ...restored('reply', A), pgpUnlock: { encrypt: false, sign: true } } };
    await mount();
    expect(ctx().inlineReplyDraft?.pgpUnlock).toEqual({ encrypt: false, sign: true });
    mounted!.unmount();

    state = { ...baseState(), restoreDraft: restored('reply', A) };
    await mount();
    expect(ctx().inlineReplyDraft).not.toHaveProperty('pgpUnlock');
  });

  // Breaks: Undo reopens a reply without the Bcc people it was going to, or as
  // a different message, whose next save leaves a second draft beside the first.
  it('hands an undone message its Bcc people, its subject and its own identity', async () => {
    state.restoreDraft = { ...restored('reply', A), bcc: 'boss@acme.example', subject: 'My own subject', composeId: 'c-1', from: 'sales@acme.example' } as Restore;
    await mount();
    expect(ctx().inlineReplyDraft).toMatchObject({ bcc: 'boss@acme.example', subject: 'My own subject', composeId: 'c-1', from: 'sales@acme.example' });
    mounted!.unmount();
    state = { ...baseState(), restoreDraft: { ...restored('forward', A), composeId: 'c-2' } as Restore };
    await mount();
    expect(ctx().inlineForwardDraft).toMatchObject({ composeId: 'c-2' });
  });

  // Breaks: an encrypted message brought back after a quit opens with
  // encryption off, and goes out readable; or its reminder is forgotten.
  it.each(['reply', 'forward'] as const)('hands a restored %s its encryption and its reminder', async (mode) => {
    state.restoreDraft = { ...restored(mode, A), pgpEncrypted: true, followUp: { afterSeconds: 60 } } as Restore;
    await mount();
    expect(mode === 'reply' ? ctx().inlineReplyDraft : ctx().inlineForwardDraft).toMatchObject({ pgpEncrypted: true, followUp: { afterSeconds: 60 } });
  });

  // THE regression of W-2: Undo send brought the message back without its
  // encryption and signature, and sent again it went out readable. "Not chosen"
  // stays "not chosen": that is not the user's "send it unencrypted".
  it.each(['reply', 'forward'] as const)('hands an undone %s what was chosen about encrypting and signing', async (mode) => {
    const seed = () => (mode === 'reply' ? ctx().inlineReplyDraft : ctx().inlineForwardDraft);
    state.restoreDraft = { ...restored(mode, A), pgpChoice: { encrypt: true, sign: true }, followUp: { afterSeconds: 60 } } as Restore;
    await mount();
    expect(seed()).toMatchObject({ pgpChoice: { encrypt: true, sign: true }, followUp: { afterSeconds: 60 } });
    mounted!.unmount();
    state = { ...baseState(), restoreDraft: restored(mode, A) };
    await mount();
    expect(seed()).not.toHaveProperty('pgpChoice');
  });

  // Breaks: Undo pressed after the user went on to another conversation: that one swallowed the
  // message without showing it, and the text was in no box, not in Drafts and not in Sent.
  it.each(['reply', 'forward'] as const)('leaves an undone %s of another conversation for its own', async (mode) => {
    opened('other', 'picked');
    Object.assign(state, { threadEmails: [OTHER], restoreDraft: restored(mode, A) });
    await mount();
    expect(state.clearRestoreDraft).not.toHaveBeenCalled();
    expect([ctx().showInlineReply, ctx().showInlineForward]).toEqual([false, false]);
    // Its own is opened, and its messages come a moment later.
    opened('a', 'picked');
    state = { ...state, threadEmails: [], loadingThread: true } as typeof state;
    await rerender();
    expect(state.clearRestoreDraft).toHaveBeenCalled();
    expect([ctx().showInlineReply, ctx().showInlineForward]).toEqual([mode === 'reply', mode === 'forward']);
    const box = mode === 'reply' ? ctx().inlineReplyDraft : ctx().inlineForwardDraft;
    expect(box).toMatchObject({ htmlContent: '<p>What I had written</p>', draftMessageId: '<restored@acme.example>' });
  });

  // THE regression: closing the forward left its draft behind, and the next
  // forward — of any message — opened on it.
  it('drops the draft when the forward closes', async () => {
    state.restoreDraft = restored('forward', A);
    await mount();
    run(() => ctx().handleCloseInlineForward());
    expect(ctx().showInlineForward).toBe(false);
    expect(ctx().inlineForwardDraft).toBeUndefined();

    // And it does not come back with the next forward of the same message.
    run(() => ctx().handleInlineForward(A));
    expect(ctx().forwardingEmail?.id).toBe('a');
    expect(ctx().inlineForwardDraft).toBeUndefined();
  });

  // A forward pointed at another message must not carry A's draft to it —
  // and pointed back at A, it gets A's draft back rather than a blank box.
  it('never hands the draft to another message\'s forward, and gives it back on its own', async () => {
    state.restoreDraft = restored('forward', A);
    await mount();
    run(() => ctx().handleInlineForward(B));
    expect(ctx().forwardingEmail?.id).toBe('b');
    expect(ctx().inlineForwardDraft).toBeUndefined();

    run(() => ctx().handleInlineForward(A));
    expect(ctx().inlineForwardDraft?.draftMessageId).toBe('<restored@acme.example>');
  });

  // Regression: a reply opened in between (it closes the forward) dropped the
  // restored forward, and the forward reopened on the same message blank —
  // saving a second draft beside the restored one, which then never went away.
  it('restores the draft when the forward returns to its own message after a reply', async () => {
    state.restoreDraft = restored('forward', A);
    await mount();
    run(() => ctx().handleReply(A, false));
    expect(ctx().showInlineForward).toBe(false);
    run(() => ctx().handleInlineForward(A));
    expect(ctx().inlineForwardDraft?.to).toBe('carol@acme.example');
    expect(ctx().inlineForwardDraft?.draftMessageId).toBe('<restored@acme.example>');
  });

  // Idempotent re-open: the shortcut pressed again on the SAME message keeps
  // what Undo send restored.
  it('keeps the draft when the forward is re-opened on the same message', async () => {
    state.restoreDraft = restored('forward', A);
    await mount();
    run(() => ctx().handleInlineForward(A));
    expect(ctx().inlineForwardDraft?.to).toBe('carol@acme.example');
  });

  // Switching conversations closes the composers; their seeds go with them.
  it('drops the draft when another conversation is opened', async () => {
    state.restoreDraft = restored('forward', A);
    await mount();
    state = { ...state, restoreDraft: null, selectedEmailId: 'other', threadEmails: [OTHER], loadingThread: true };
    await rerender();
    expect(ctx().showInlineForward).toBe(false);
    expect(ctx().inlineForwardDraft).toBeUndefined();
  });
});

describe('useEmailDetail — the reply composer\'s seed', () => {
  // The reply side of the same bug: a draft restored for A, then Reply on B
  // (one hover icon away in the chat), opened B's reply holding A's draft —
  // A's recipients, and A's stored draft to replace and delete.
  it('never hands a draft to another message\'s composer', async () => {
    state.restoreDraft = restored('reply', A);
    await mount();
    expect(ctx().inlineReplyDraft?.to).toBe('carol@acme.example');

    run(() => ctx().handleReply(B, false));
    expect(ctx().replyingToEmail?.id).toBe('b');
    expect(ctx().inlineReplyDraft).toBeUndefined();

    // Back on A, the draft is A's again.
    run(() => ctx().handleReply(A, false));
    expect(ctx().inlineReplyDraft?.draftMessageId).toBe('<restored@acme.example>');
  });

  it('drops the draft for Reply all on another message too', async () => {
    state.restoreDraft = restored('reply', A);
    await mount();
    run(() => ctx().handleReplyAll(B, false));
    expect(ctx().inlineReplyMode).toBe('replyAll');
    expect(ctx().inlineReplyDraft).toBeUndefined();
  });

  // Switching Reply to Reply all on the same message is not a new reply —
  // the restored text stays.
  it('keeps the draft when the reply stays on the same message', async () => {
    state.restoreDraft = restored('reply', A);
    await mount();
    run(() => ctx().handleReplyAll(A, false));
    expect(ctx().replyingToEmail?.id).toBe('a');
    expect(ctx().inlineReplyDraft?.to).toBe('carol@acme.example');
  });

  // Regression: Reply -> Forward -> Reply on the SAME message opened an empty
  // reply. It had lost the stored draft's Message-ID, so it autosaved a second
  // draft, and the Undo-send draft stayed in Drafts after the reply was sent.
  it('restores the draft when the reply returns to its own message', async () => {
    state.restoreDraft = restored('reply', A);
    await mount();
    run(() => ctx().handleInlineForward(A));
    expect(ctx().showInlineReply).toBe(false);
    expect(ctx().inlineForwardDraft).toBeUndefined(); // the reply's draft is not the forward's

    run(() => ctx().handleReply(A, false));
    expect(ctx().inlineReplyDraft?.to).toBe('carol@acme.example');
    expect(ctx().inlineReplyDraft?.draftMessageId).toBe('<restored@acme.example>');
  });

  // Idempotent re-open: the same message's Reply pressed twice hands the
  // composer the very same draft, not a copy that would look like a change.
  it('hands the same draft on a repeated open', async () => {
    state.restoreDraft = restored('reply', A);
    await mount();
    const first = ctx().inlineReplyDraft;
    run(() => ctx().handleReply(A, false));
    run(() => ctx().handleReply(A, false));
    expect(ctx().inlineReplyDraft).toBe(first);
  });

  // Closing is the one retarget that ends the seed: the box is gone, and its
  // draft was saved or deleted by the close. Even when the box open at the
  // time was another message's, the next reply starts fresh — Drafts, not the
  // pane, is where a kept draft lives after its composer closed.
  it('drops the draft when the reply closes, whichever message it was on', async () => {
    state.restoreDraft = restored('reply', A);
    await mount();
    run(() => ctx().handleReply(B, false));
    run(() => ctx().handleCloseInlineReply());
    run(() => ctx().handleReply(A, false));
    expect(ctx().inlineReplyDraft).toBeUndefined();
  });

  it('drops the draft when another conversation is opened', async () => {
    state.restoreDraft = restored('reply', A);
    await mount();
    state = { ...state, restoreDraft: null, selectedEmailId: 'other', threadEmails: [OTHER], loadingThread: true };
    await rerender();
    expect(ctx().showInlineReply).toBe(false);
    expect(ctx().inlineReplyDraft).toBeUndefined();
  });

  // The popup path never touches the inline seed.
  it('leaves the inline draft alone when replying in the popup', async () => {
    state.restoreDraft = restored('reply', A);
    await mount();
    run(() => ctx().handleReply(B, true));
    expect(state.openCompose).toHaveBeenCalledWith('reply', expect.objectContaining({ id: 'b' }));
    expect(ctx().replyingToEmail?.id).toBe('a');
    expect(ctx().inlineReplyDraft?.to).toBe('carol@acme.example');
  });
});

describe('useEmailDetail — the auto-opened draft', () => {
  /** B's reply, saved to Drafts by the AI pipeline. */
  const storedAIDraft = () => ({
    messageId: '<stored@acme.example>',
    toAddress: 'bob@acme.example',
    ccAddress: '',
    subject: 'Re: Q3',
    cleanBody: 'Sounds good.',
  });

  // Precondition: the thread opens with its stored draft on the newest message.
  it('opens the stored draft on the newest message', async () => {
    bridge.storedDraft = storedAIDraft();
    bridge.proposals = [{ id: 'decision-1', emailId: 'b', proposedAction: 'reply' }];
    await mount();
    expect(ctx().replyingToEmail?.id).toBe('b');
    expect(ctx().inlineReplyDraft?.draftMessageId).toBe('<stored@acme.example>');
    expect(ctx().inlineReplyDraft?.agentDecisionId).toBe('decision-1');
  });

  // THE regression (verified by probe before the fix): forward the newest
  // message ('f' or its hover icon), then Reply on it again — the reply came
  // back empty, without the stored draft's Message-ID or the AI decision it
  // answers. Sending it wrote a second message and left this draft in Drafts,
  // to auto-open next session on a thread already answered.
  it('restores the draft when the reply returns to its own message after a forward', async () => {
    bridge.storedDraft = storedAIDraft();
    bridge.proposals = [{ id: 'decision-1', emailId: 'b', proposedAction: 'reply' }];
    await mount();
    run(() => ctx().handleInlineForward());
    expect(ctx().forwardingEmail?.id).toBe('b');
    run(() => ctx().handleReply());
    expect(ctx().inlineReplyDraft?.draftMessageId).toBe('<stored@acme.example>');
    expect(ctx().inlineReplyDraft?.agentDecisionId).toBe('decision-1');
  });

  // An AI reply not saved to Drafts yet opened addressed to the sender, a no-reply
  // box for a shop or a ticket system, while the saved one goes to the Reply-To.
  it.each([
    ['desk@shop.example', 'desk@shop.example'],
    // The user's own send-as address is no one to answer.
    ['sales@example.test', 'Bob Ray <no-reply@shop.example>'],
    [null, 'Bob Ray <no-reply@shop.example>'],
  ])('addresses an unsaved AI reply by the Reply-To (%s) of the message', async (replyTo, to) => {
    bridge.proposals = [{ id: 'decision-1', emailId: 'b', proposedAction: 'reply', draftBody: 'Sounds good.' }];
    const asked = { ...B, fromAddress: 'no-reply@shop.example', replyTo } as EmailRecord;
    Object.assign(state, {
      accounts: [{ id: 'work', email: 'me@example.test', identities: ['me@example.test', 'sales@example.test'] }],
      emails: [A, asked, OTHER], threadEmails: [A, asked],
    });
    await mount();
    expect(ctx().inlineReplyDraft).toMatchObject({ to, isAIDraft: true, agentDecisionId: 'decision-1' });
  });

  // And it never follows the reply to an older message.
  it('never hands the thread draft to a reply on an older message', async () => {
    bridge.storedDraft = storedAIDraft();
    await mount();
    run(() => ctx().handleReply(A, false));
    expect(ctx().replyingToEmail?.id).toBe('a');
    expect(ctx().inlineReplyDraft).toBeUndefined();
  });

  // KNOWN GAP, recorded rather than fixed here: the seed is the draft as it
  // was OPENED. When the reply is edited, its autosave writes a new draft and
  // deletes this one (a new Message-ID), but nothing reports that back to the
  // seed — so a reply reopened after a detour shows the opened text and
  // points at the Message-ID that autosave already deleted; its next save
  // then leaves the edited draft in Drafts. The composer does not report its
  // saves to the pane (InlineReply / useDraftAutosave). This was so before
  // the chat's hover icons too; the test pins only what the pane CAN see.
  it('KNOWN GAP: reopens the draft as it was opened, not as last autosaved', async () => {
    bridge.storedDraft = storedAIDraft();
    await mount();
    const opened = ctx().inlineReplyDraft;
    run(() => ctx().handleInlineForward());
    run(() => ctx().handleReply());
    expect(ctx().inlineReplyDraft).toBe(opened);
  });
});

describe('useEmailDetail — editing a selected draft during autosave', () => {
  const draft = email({
    id: 'editing', messageId: '<editing@acme.example>', tags: '|Drafts|draft|',
    date: ELEVEN_AM + 60, cleanBody: 'Opened draft', rawBody: '<p>Opened draft</p>',
  });
  const openSelectedDraft = async () => {
    state = { ...state, selectedEmailId: draft.id, emails: [draft], threadEmails: [A, B, draft] };
    await mount();
    expect(ctx()?.showInlineReply).toBe(true);
    expect(ctx()?.replyingToEmail?.id).toBe(B.id);
  };

  // Breaks: opening a draft writes the user's mail domain, which its Message-ID
  // ends in, to app.log.
  it.each([
    ['in its conversation', [A, B, draft], 'draft inline (editing)'],
    ['that stands alone', [draft], 'in the full composer (editing)'],
  ])('names an opened draft %s in the log without its domain', async (_where, threadEmails, line) => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      state = { ...state, selectedEmailId: draft.id, emails: [draft], threadEmails };
      await mount();
      expect(logs.containing('draft: opened')).toEqual([expect.stringContaining(line)]);
      expect(logs.containing('acme.example')).toEqual([]);
    } finally {
      logs.stop();
    }
  });

  it('resolves the selected draft from raw thread rows when a list refresh omits it', async () => {
    state = { ...state, selectedEmailId: draft.id, emails: [], threadEmails: [A, B, draft] };
    await mount();
    expect(ctx()).not.toBeNull();
    expect(ctx()?.showInlineReply).toBe(true);
    expect(ctx()?.threadEmails.map(e => e.id)).toEqual([A.id, B.id]);
  });

  it('keeps the same live editor through repeated save-then-delete replacements', async () => {
    mountEditor = true;
    let sequence = 0;
    const save = vi.fn(async (_draft: unknown) => ({ success: true, messageId: `<saved-${++sequence}@acme.example>` }));
    let finishUpload!: () => void;
    save.mockImplementationOnce(() => new Promise(resolve => {
      finishUpload = () => resolve({ success: true, messageId: `<saved-${++sequence}@acme.example>` });
    }));
    const remove = vi.fn(async () => {
      // The main-process drafts:removed event drops the superseded row from
      // every store view. The selected id deliberately does not change.
      state = { ...state, emails: [], threadEmails: [A, B] };
      mounted!.rerender(<Harness />);
      return { success: true };
    });
    Object.assign(window.electronAPI.drafts, { save, delete: remove });
    await openSelectedDraft();
    const seed = ctx().inlineReplyDraft;
    const editor = mounted!.byLabel('Draft editor') as HTMLTextAreaElement;
    typeInto(editor, 'Edited with AI polish');
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(save).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
    // Further edits during the upload belong to the live editor, not the
    // snapshot that was just sent to drafts.save.
    typeInto(editor, 'Kept typing during upload');
    await act(async () => { finishUpload(); });
    expect(remove).toHaveBeenCalledWith({ messageId: draft.messageId, accountId: 'work', replacedBy: '<saved-1@acme.example>' });
    expect(ctx()).not.toBeNull();
    expect(ctx()?.showInlineReply).toBe(true);
    expect(ctx()?.inlineReplyDraft).toBe(seed);
    expect(ctx()?.replyingToEmail?.id).toBe(B.id);
    expect(ctx()?.threadMessageTotal).toBe(2);
    expect(mounted!.byLabel('Draft editor')).toBe(editor);
    expect(editor.value).toBe('Kept typing during upload');

    typeInto(editor, 'Kept typing after autosave');
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0]).toMatchObject({ body: 'Kept typing after autosave' });
    expect(remove).toHaveBeenLastCalledWith({ messageId: '<saved-1@acme.example>', accountId: 'work', replacedBy: '<saved-2@acme.example>' });
    expect(mounted!.byLabel('Draft editor')).toBe(editor);
  });

  it('reanchors to the real conversation when the editor closes after replacement', async () => {
    await openSelectedDraft();
    state = { ...state, emails: [], threadEmails: [A, B] };
    await rerender();
    expect(ctx()).not.toBeNull();
    run(() => ctx().handleCloseInlineReply());
    expect(state.selectEmail).toHaveBeenCalledWith(B.id);
    // A real selection change ends the retained draft and its composer.
    state = { ...state, selectedEmailId: B.id, emails: [A, B] };
    await rerender();
    expect(ctx()?.showInlineReply).toBe(false);
  });

  it.each(['selection', 'clear', 'account', 'unified-account'] as const)('drops the retained anchor on %s changes', async change => {
    await openSelectedDraft();
    state = { ...state, emails: [], threadEmails: [A, B] };
    await rerender();
    expect(ctx()).not.toBeNull();
    state = {
      ...state,
      ...(change === 'selection' ? { selectedEmailId: OTHER.id, threadEmails: [OTHER], loadingThread: true }
        : change === 'clear' ? { selectedEmailId: null }
          : change === 'unified-account' ? { viewAccountId: 'another-account', threadEmails: [] }
          : { activeAccountId: 'personal', threadEmails: [] }),
    };
    await rerender();
    if (change === 'selection') {
      expect(ctx()?.showInlineReply).toBe(false);
      expect(ctx()?.selectedEmailId).toBe(OTHER.id);
    } else {
      expect(ctx()).toBeNull();
    }
  });
});

describe('useEmailDetail — the row of the draft that is open in the popup', () => {
  const alone = email({ id: 'alone', threadId: 't-alone', messageId: '<alone@acme.example>', tags: '|Drafts|draft|', date: ELEVEN_AM, cleanBody: 'Stored', rawBody: '<p>Stored</p>' });
  let letGo = () => {};
  afterEach(() => letGo());

  // THE regression: the click opened the stored copy over the window, without the words
  // typed since the last save. The window comes forward as it is, back on the list.
  it('leaves the popup as it is and goes back to the list', async () => {
    const claim = vi.fn((messageId: string) => messageId === alone.messageId);
    letGo = answerForPopupDrafts(claim);
    state = { ...state, emails: [alone], threadEmails: [alone] };
    opened(alone.id, 'picked');
    await mount();
    expect(claim).toHaveBeenCalledWith(alone.messageId, true);
    expect(state.editDraftInComposer).not.toHaveBeenCalled();
    expect(state.clearSelectedEmail).toHaveBeenCalledOnce();
  });

  // Breaks: any other draft can no longer be opened while the popup is up.
  it('opens a draft that the popup does not hold', async () => {
    letGo = answerForPopupDrafts(() => false);
    state = { ...state, selectedEmailId: alone.id, emails: [alone], threadEmails: [alone] };
    await mount();
    expect(state.editDraftInComposer).toHaveBeenCalledWith(expect.objectContaining({ draftMessageId: alone.messageId }), expect.anything());
  });

  // Breaks: Delete goes on to a draft that stands alone, its window takes the
  // cursor, and the u that was to take the delete back is typed into it.
  it.each([['picked', false], ['went on', true]] as const)('gives the cursor to a draft the user %s to open: %s', async (how, openedItself) => {
    state = { ...state, emails: [alone], threadEmails: [alone] };
    opened(alone.id, how);
    await mount();
    expect(state.editDraftInComposer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ draftMessageId: alone.messageId }), { openedItself });
  });

  const answer = email({ id: 'answer', messageId: '<answer@acme.example>', tags: '|Drafts|draft|', date: ELEVEN_AM + 60, rawBody: '<p>x</p>' });
  const claims = () => {
    const claim = vi.fn((messageId: string, _takesCursor: boolean) => messageId === answer.messageId);
    letGo = answerForPopupDrafts(claim);
    state = { ...state, threadEmails: [A, B, answer], emails: [A, B, answer], compose: { isOpen: true, mode: 'reply', replyToEmail: B } } as typeof state;
    return claim;
  };

  // Breaks: opening a conversation whose answer is in the popup throws the reader
  // out of it, or brings a window forward that the user has put away.
  it('keeps a conversation open whose answer is in the popup, and leaves the popup alone', async () => {
    const claim = claims();
    opened('b', 'picked');
    await mount();
    expect(state.clearSelectedEmail).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(ctx().showInlineReply).toBe(false);
  });

  // THE regression (KEYS-R4): the row of an answer whose popup is minimized opened
  // the conversation only. The words typed stayed in the bar at the bottom, and
  // nothing on screen said so.
  it('brings the popup forward when the row of its answer is clicked, once, with the conversation behind it', async () => {
    const claim = claims();
    opened(answer.id, 'picked');
    await mount();
    expect(claim).toHaveBeenCalledExactlyOnceWith(answer.messageId, true);
    expect(state.clearSelectedEmail).not.toHaveBeenCalled();
    expect(ctx().displayEmail.id).toBe('a');
    expect(ctx().showInlineReply).toBe(false);

    // Minimized again to read the conversation: new mail in it must not bring it back.
    state = { ...state, threadEmails: [A, B, answer, email({ ...B, id: 'later', messageId: '<later@acme.example>', date: ELEVEN_AM + 120 })] };
    await rerender();
    expect(claim).toHaveBeenCalledOnce();

    // Back to the list, and the row is clicked once more.
    state.selectedEmailId = null;
    await rerender();
    opened(answer.id, 'picked');
    await rerender();
    expect(claim).toHaveBeenCalledTimes(2);
  });

  // Breaks: Older and Newer through Drafts throw the window over the conversation.
  it('leaves the popup minimized when the reader only comes by its answer', async () => {
    const claim = claims();
    opened(answer.id, 'went on');
    await mount();
    expect(claim).not.toHaveBeenCalled();
  });
});

describe('useEmailDetail — a saved answer that opens with its conversation', () => {
  const stored = { messageId: '<stored@acme.example>', toAddress: 'bob@acme.example', ccAddress: 'team@acme.example', subject: 'Re: Q3', rawBody: '<p>Half an answer</p>' };
  const inThread = email({ id: 'answer', messageId: '<answer@acme.example>', tags: '|Drafts|draft|', date: ELEVEN_AM + 60, rawBody: '<p>x</p>' });
  const goOnWriting = (mode = 'reply') => run(() => { document.dispatchEvent(new CustomEvent('sarvinbox:inline-reply', { detail: { mode, goesOnWriting: true } })); });

  // THE regression (KEYS-R2): after Delete the next conversation's unsent answer
  // opened and took the cursor, and the u that was to take the delete back was
  // typed into it.
  it.each<[string, () => void]>([
    ['found in the store', () => { bridge.storedDraft = stored; }],
    ['loaded with the conversation', () => { state.threadEmails = [A, B, inThread]; }],
    ['suggested by the AI', () => { bridge.proposals = [{ id: 'p', emailId: 'b', proposedAction: 'reply', draftBody: 'Yes' }]; }],
  ])('says that nobody asked for it (%s)', async (_what, arrange) => {
    arrange();
    opened('b', 'went on');
    await mount();
    expect(ctx().showInlineReply).toBe(true);
    expect(ctx().inlineReplyOpenedItself).toBe(true);
  });

  // Breaks: a click on a draft in Drafts leaves the user typing into nothing.
  it.each([['picked', false], ['went on', true]] as const)('counts as asked for when its own row was clicked (%s)', async (how, openedItself) => {
    state = { ...state, threadEmails: [A, B, inThread], emails: [A, B, inThread] };
    opened(inThread.id, how);
    await mount();
    expect(ctx().showInlineReply).toBe(true);
    expect(ctx().inlineReplyOpenedItself).toBe(openedItself);
  });

  // Breaks: r, now the way into the box, rewrites whom the saved answer goes to:
  // with "reply to the sender only" the people in Cc are dropped without a word.
  it('r puts the cursor into it and leaves its people alone; Reply addresses it anew', async () => {
    bridge.storedDraft = stored;
    await mount();
    goOnWriting();
    expect(ctx().inlineReplyOpenedItself).toBe(false);
    expect(ctx().inlineReplyMode).toBe('replyAll');
    expect(ctx().inlineReplyDraft).toMatchObject({ cc: 'team@acme.example', draftMessageId: stored.messageId });
    // Asked for by now, so r answers as chosen in Settings, as it always did.
    goOnWriting();
    expect(ctx().inlineReplyMode).toBe('reply');
  });

  it.each(['reply', 'replyAll'] as const)('the buttons and their keys do what they say (%s)', async (mode) => {
    bridge.storedDraft = stored;
    await mount();
    run(() => { document.dispatchEvent(new CustomEvent('sarvinbox:inline-reply', { detail: { mode, goesOnWriting: false } })); });
    expect(ctx().inlineReplyMode).toBe(mode);
    expect(ctx().inlineReplyOpenedItself).toBe(false);
  });

  // Breaks: r in a conversation without a saved answer opens nothing.
  it('r opens a new reply where there is none', async () => {
    await mount();
    goOnWriting();
    expect(ctx().showInlineReply).toBe(true);
    expect(ctx().inlineReplyMode).toBe('reply');
    expect(ctx().inlineReplyOpenedItself).toBe(false);
  });

  // Breaks: Undo send brings the message back, and the next words go nowhere.
  it('a reply that Undo send reopened was asked for', async () => {
    bridge.storedDraft = stored;
    await mount();
    state.restoreDraft = restored('reply', B);
    await rerender();
    expect(ctx().showInlineReply).toBe(true);
    expect(ctx().inlineReplyOpenedItself).toBe(false);
  });
});

describe('useEmailDetail — several drafts in one conversation', () => {
  const draftRow = (id: string, minutes: number) => email({ id, messageId: `<${id}@acme.example>`, tags: '|Drafts|draft|', date: ELEVEN_AM + minutes * 60, rawBody: `<p>Text of ${id}</p>`, cleanBody: `Text of ${id}` });
  const OLDER = draftRow('older', 1);
  const NEWER = draftRow('newer', 2);
  const hold = (...drafts: EmailRecord[]) => { state = { ...state, threadEmails: [A, B, ...drafts], emails: [A, B, OTHER, ...drafts] }; };
  const letItLook = async () => { await rerender(); for (let i = 0; i < 5; i++) await settle(); };
  /** The reader goes to another mail and back, the hook staying as it does beside the list. */
  const goAwayAndTo = async (id: string, ...drafts: EmailRecord[]) => {
    for (const [next, load] of [[OTHER.id, () => { state.threadEmails = [OTHER]; }], [id, () => hold(...drafts)]] as const) {
      state = { ...state, loadingThread: true };
      opened(next, 'picked');
      await rerender();
      load();
      state = { ...state, loadingThread: false };
      await letItLook();
    }
  };
  const boxText = () => (ctx().showInlineReply ? ctx().inlineReplyDraft?.htmlContent : null);
  /** `row` is what the composer of this message has saved. */
  const wroteDraft = (composeId: string, row: EmailRecord) => {
    const Composer = () => { useDraftAutosave({ composeId, to: '', subject: '', body: '', htmlBody: '', initialDraftMessageId: row.messageId }); return null; };
    render(<Composer />).unmount();
  };

  // THE regression of W-3: once a message had gone out in a conversation, a draft
  // written there afterwards did not open from Drafts until the app was started
  // again. The reader showed the conversation and not a word about the text.
  it('opens the draft the user clicked, although a message was sent there', async () => {
    Object.assign(state, { sentThreadKeys: ['t1'] });
    hold(OLDER);
    opened(OLDER.id, 'picked');
    await mount();
    expect(boxText()).toContain('Text of older');
    expect(ctx().inlineReplyDraft?.draftMessageId).toBe(OLDER.messageId);
  });

  // Breaks: Delete goes on to the draft of an answer that is on its way, and its
  // box takes the keys, or it is sent twice. Only a click asks for it.
  it('does not open one the reader only went on to in a conversation just answered', async () => {
    Object.assign(state, { sentThreadKeys: ['t1'] });
    hold(OLDER);
    opened(OLDER.id, 'went on');
    await mount();
    expect(ctx().showInlineReply).toBe(false);
  });

  // THE regression of WX-2: with two drafts in one conversation a click on either
  // opened the newer one, and nothing on screen said that the older one exists.
  it('opens the very draft that was clicked, and the newest with the conversation', async () => {
    hold(OLDER, NEWER);
    opened(OLDER.id, 'picked');
    await mount();
    expect(boxText()).toContain('Text of older');
    await goAwayAndTo(B.id, OLDER, NEWER);
    expect(boxText()).toContain('Text of newer');
  });

  // Breaks (WX-2): the newer draft is sent or thrown away, and the older one, now
  // the row in Drafts, does not open any more: its text cannot be reached.
  it('opens the older one from its row once the newer one is thrown away', async () => {
    hold(OLDER, NEWER);
    opened(NEWER.id, 'picked');
    await mount();
    expect(boxText()).toContain('Text of newer');
    run(() => ctx().handleCloseInlineReply({ dismissed: true }));
    await goAwayAndTo(OLDER.id, OLDER);
    expect(boxText()).toContain('Text of older');
  });

  // THE regression of W-3 beside the list: "Save draft" was taken for "never show
  // this again", so the text just put aside did not open, neither from its row nor
  // with the conversation, although nothing was ever sent.
  it('keeps the box shut after "Save draft" while the user is there, and offers the draft on the next visit', async () => {
    hold(OLDER);
    await mount();
    expect(boxText()).toContain('Text of older');
    run(() => ctx().handleCloseInlineReply({ kept: true }));
    expect(ctx().showInlineReply).toBe(false);
    // The saved text comes back as a new row: no reason to open it under their hands.
    hold(NEWER);
    await letItLook();
    expect(ctx().showInlineReply).toBe(false);
    await goAwayAndTo(B.id, NEWER);
    expect(boxText()).toContain('Text of newer');
  });

  // Breaks: closed from its row in Drafts, the box opens again at once on the
  // message the reader goes back to.
  it('stays shut on the message the reader falls back to', async () => {
    hold(OLDER);
    opened(OLDER.id, 'picked');
    await mount();
    run(() => ctx().handleCloseInlineReply({ kept: true }));
    expect(state.selectEmail).toHaveBeenCalledWith(B.id);
    hold(NEWER);
    state = { ...state, selectedEmailId: B.id };
    await letItLook();
    expect(ctx().showInlineReply).toBe(false);
  });

  // Breaks: a draft thrown away opens again by itself, from a row that a sync
  // brought back.
  it('does not offer a draft again that was thrown away, until something new is written there', async () => {
    hold(OLDER);
    await mount();
    run(() => ctx().handleCloseInlineReply({ dismissed: true }));
    await goAwayAndTo(B.id, OLDER);
    expect(ctx().showInlineReply).toBe(false);
    run(() => ctx().handleReply(B, false));
    run(() => ctx().handleCloseInlineReply({ kept: true }));
    await goAwayAndTo(B.id, NEWER);
    expect(boxText()).toContain('Text of newer');
  });

  // Breaks: the draft of a message that is on its way opens at a click, or in the
  // place of the one saved after it, and the same message is sent twice.
  it('never opens the draft of the message being sent, also not at a click', async () => {
    wroteDraft('c-sent', NEWER);
    Object.assign(state, { sentComposeIds: ['c-sent'] });
    hold(OLDER, NEWER);
    opened(NEWER.id, 'picked');
    await mount();
    expect(ctx().showInlineReply).toBe(false);
    await goAwayAndTo(B.id, OLDER, NEWER);
    expect(boxText()).toContain('Text of older');
  });

  // Breaks: as above, for a draft that is found in the store and not in the
  // conversation's own rows.
  it('never opens the draft of the message being sent when the store finds it', async () => {
    wroteDraft('c-stored', NEWER);
    Object.assign(state, { sentComposeIds: ['c-stored'] });
    bridge.storedDraft = { messageId: NEWER.messageId, toAddress: 'bob@acme.example', subject: 'Re: Q3', rawBody: '<p>Sent</p>' };
    await mount();
    expect(ctx().showInlineReply).toBe(false);
  });
});

describe('useEmailDetail — an answer the AI has sent by itself', () => {
  let say: (data: { emailId: string; sent?: boolean }) => void;
  const loadThread = vi.fn(async () => {});
  beforeEach(() => {
    loadThread.mockClear();
    Object.assign(state, { loadThread });
    Object.assign(window.electronAPI.agent, { onDraftReady: (callback: typeof say) => { say = callback; return () => {}; } });
  });

  // THE regression of AI82-4: the open conversation did not show that it had been
  // answered, and the user answered a second time. Read quietly: the spinner takes
  // an open reply box, with what is typed in it, off the page.
  it('is shown in the open conversation, also while a reply is being written', async () => {
    clearActionNotice();
    const said = () => useActionNoticeStore.getState().notice?.text;
    await mount();
    act(() => say({ emailId: 'a', sent: true }));
    expect(loadThread).toHaveBeenCalledExactlyOnceWith('t1', { quiet: true });
    expect(said()).toBeUndefined();
    run(() => ctx().handleReply(B, false));
    act(() => say({ emailId: 'b', sent: true }));
    expect(loadThread).toHaveBeenCalledTimes(2);
    expect(ctx()).toMatchObject({ showInlineReply: true, replyingToEmail: { id: 'b' } });
    // The answer can stand below the box, out of sight: a sentence says it.
    expect(said()).toBe('Auto-send has just answered this conversation. Your own reply was not sent.');
    clearActionNotice();
  });

  // Breaks: every automatic answer anywhere reads the open conversation again, or
  // a draft, which is not a message, does.
  it('changes nothing for another conversation, nor when it is only a draft', async () => {
    await mount();
    act(() => { say({ emailId: 'other', sent: true }); say({ emailId: 'b' }); });
    expect(loadThread).not.toHaveBeenCalled();
  });

  // Breaks: the answer that comes in pulls the page away from under the words
  // being typed. Without a composer, the new message is brought into view.
  it.each([[true, 0], [false, 1]])('comes into view only when nothing is being written (writing: %s)', async (writing, times) => {
    const card = document.createElement('div');
    card.id = 'thread-answer';
    card.scrollIntoView = vi.fn();
    const composer = document.createElement('div');
    composer.setAttribute('data-composer', '');
    composer.innerHTML = '<input>';
    document.body.append(card, composer);
    try {
      await mount();
      if (writing) composer.querySelector('input')!.focus();
      state.threadEmails = [A, B, email({ ...B, id: 'answer', messageId: '<auto@acme.example>', tags: '|Sent|read|', date: ELEVEN_AM + 60 })];
      await rerender();
      act(() => { vi.advanceTimersByTime(200); });
      expect(card.scrollIntoView).toHaveBeenCalledTimes(times);
    } finally {
      card.remove();
      composer.remove();
    }
  });
});

describe('useEmailDetail — replies from the end-of-chat row', () => {
  // The row and the keyboard shortcuts pass no email: they answer the NEWEST
  // message of the thread, whichever row the reader selected.
  it('answers the newest message when no email is given', async () => {
    state.selectedEmailId = 'a';
    await mount();
    run(() => ctx().handleReply());
    expect(ctx().replyingToEmail?.id).toBe('b');
    run(() => ctx().handleInlineForward());
    expect(ctx().forwardingEmail?.id).toBe('b');
  });
});

describe('useEmailDetail — focusing an inline composer once it has mounted', () => {
  const REPLY_ID = 'inline-reply-compose';
  const FORWARD_ID = 'inline-forward-compose';
  /** A composer as InlineReply / InlineForward render it: `fieldHtml` is the field the pane focuses. */
  const plantComposer = (id: string, fieldHtml: string) => {
    const composer = document.createElement('div');
    composer.id = id;
    const scrolls = vi.fn();
    composer.scrollIntoView = scrolls;
    composer.innerHTML = fieldHtml;
    document.body.appendChild(composer);
    const focus = vi.spyOn(composer.firstElementChild as HTMLElement, 'focus');
    return { scrolls, focus };
  };
  /** How many times the pane went looking for the composer `id`. */
  const lookupsFor = (spy: { mock: { calls: unknown[][] } }, id: string) =>
    spy.mock.calls.filter(([asked]) => asked === id).length;
  afterEach(() => {
    // The getElementById spies, so one test's lookups never count in the next.
    vi.restoreAllMocks();
    document.getElementById(REPLY_ID)?.remove();
    document.getElementById(FORWARD_ID)?.remove();
  });

  // Reply must put the caret in the editor, or the reader's typing goes nowhere.
  it('scrolls to the reply composer and focuses its editor', async () => {
    await mount();
    const { scrolls, focus } = plantComposer(REPLY_ID, '<div class="ProseMirror" tabindex="0"></div>');
    run(() => ctx().handleReply(B, false));
    vi.advanceTimersByTime(100);
    expect(scrolls).toHaveBeenCalledExactlyOnceWith({ behavior: 'smooth', block: 'end' });
    expect(focus).toHaveBeenCalledOnce();
  });

  // Forward must land on its To field: that is the first thing a forward needs.
  it('scrolls to the forward composer and focuses its To field', async () => {
    await mount();
    const { scrolls, focus } = plantComposer(FORWARD_ID, '<input type="text" />');
    run(() => ctx().handleInlineForward(B));
    vi.advanceTimersByTime(100);
    expect(scrolls).toHaveBeenCalledExactlyOnceWith({ behavior: 'smooth', block: 'end' });
    expect(focus).toHaveBeenCalledOnce();
  });

  // Undo send reopens the reply, and the reader expects to carry on typing in it.
  it('focuses the reply editor that Undo send reopened', async () => {
    const { focus } = plantComposer(REPLY_ID, '<div contenteditable="true"></div>');
    state.restoreDraft = restored('reply', A);
    await mount();
    vi.advanceTimersByTime(100);
    expect(focus).toHaveBeenCalledOnce();
  });

  // Regression: Undo send of a FORWARD went looking for the reply composer,
  // which is not on screen, so the restored forward was never scrolled to or
  // focused and the reader's typing went nowhere.
  it('focuses the To field of a forward that Undo send reopened', async () => {
    const { scrolls, focus } = plantComposer(FORWARD_ID, '<input type="text" />');
    state.restoreDraft = restored('forward', A);
    await mount();
    vi.advanceTimersByTime(100);
    expect(scrolls).toHaveBeenCalledExactlyOnceWith({ behavior: 'smooth', block: 'end' });
    expect(focus).toHaveBeenCalledOnce();
  });

  // The composer mounts a beat after the click: a single early look would miss
  // it and leave the caret wherever it was.
  it('focuses a composer that mounts while the pane is still looking for it', async () => {
    await mount();
    run(() => ctx().handleReply(B, false));
    vi.advanceTimersByTime(100);
    const { focus } = plantComposer(REPLY_ID, '<div class="ProseMirror" tabindex="0"></div>');
    vi.advanceTimersByTime(150);
    expect(focus).toHaveBeenCalledOnce();
  });

  // The editor mounts inside the composer's box after the box itself: finding
  // the box with no editor yet must keep looking, not stop at the scroll.
  it('keeps looking until the editor mounts inside a composer already on screen', async () => {
    await mount();
    const composer = document.createElement('div');
    composer.id = REPLY_ID;
    composer.scrollIntoView = vi.fn();
    document.body.appendChild(composer);
    run(() => ctx().handleReply(B, false));
    vi.advanceTimersByTime(100);
    expect(composer.scrollIntoView).toHaveBeenCalledOnce();

    composer.innerHTML = '<div class="ProseMirror" tabindex="0"></div>';
    const focus = vi.spyOn(composer.firstElementChild as HTMLElement, 'focus');
    vi.advanceTimersByTime(150);
    expect(focus).toHaveBeenCalledOnce();
  });

  // A composer that never mounts must not be polled for forever: one look,
  // five retries 150 ms apart, then nothing.
  it('gives up after five retries when the composer never mounts', async () => {
    await mount();
    const lookups = vi.spyOn(document, 'getElementById');
    run(() => ctx().handleReply(B, false));
    vi.advanceTimersByTime(100 + 5 * 150);
    expect(lookupsFor(lookups, REPLY_ID)).toBe(6);
    vi.advanceTimersByTime(10_000);
    expect(lookupsFor(lookups, REPLY_ID)).toBe(6);
  });

  // The composer side of main's CI leak: retries outlived a closed pane and
  // went looking in a document that, at the end of a test file, was gone.
  it('stops looking when the pane closes first', async () => {
    await mount();
    run(() => ctx().handleReply(B, false));
    vi.advanceTimersByTime(100); // the first look: nothing there yet
    mounted!.unmount();
    mounted = undefined;
    const lookups = vi.spyOn(document, 'getElementById');
    vi.advanceTimersByTime(10_000);
    expect(lookupsFor(lookups, REPLY_ID)).toBe(0);
  });
});
