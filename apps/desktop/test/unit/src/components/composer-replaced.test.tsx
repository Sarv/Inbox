// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmailStore, RestoreDraft, StoredAccount } from '../../../../src/store/types';
import type { ReplySource } from '../../../../src/utils/reply-source';
import { act, cleanup, fire, render, settle, typeInto } from '../../../helpers/render';

/**
 * One popup, many requests to write a message: the real compose slice, the real
 * composers and the real autosave, mounted the way App mounts them. Only the
 * editor, the recipient field and main are replaced.
 */
const h = vi.hoisted(() => ({ discardDraft: vi.fn(), send: vi.fn() }));
vi.mock('../../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  const { createComposeSlice } = await import('../../../../src/store/slices/compose-slice');
  return { useEmailStore: create((...args: unknown[]) => ({
    ...createComposeSlice(...(args as Parameters<typeof createComposeSlice>)),
    accounts: [], activeAccountId: null, viewAccountId: null, selectedVirtualFolder: null, imapConfig: null,
    emails: [], threadEmails: [], searchResults: [], sectionData: {}, _accountIdFor: () => 'work', sendEmail: h.send, discardDraft: h.discardDraft,
  })) };
});
vi.mock('../../../../src/services/ai-service', () => ({ getDefaultProvider: () => null }));
vi.mock('../../../../src/hooks/usePgpCompose', () => ({
  usePgpCompose: () => ({ state: { available: false, encrypt: false, request: undefined }, settled: async () => true }),
}));
// The real rule, listened to: what it is asked is this composer's part.
vi.mock('../../../../src/utils/reply-recipients', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../src/utils/reply-recipients')>();
  return { ...real, replyRecipients: vi.fn(real.replyRecipients) };
});
vi.mock('../../../../src/utils/attachment-reminder', () => ({ checkAttachmentBeforeSend: vi.fn(async () => true) }));
vi.mock('../../../../src/components/EmailInput', () => ({
  EmailInput: ({ value, onChange, placeholder, autoFocus }: { value: string; onChange: (value: string) => void; placeholder: string; autoFocus?: boolean }) =>
    <input data-field={placeholder} data-takes-cursor={autoFocus} value={value} onChange={(event) => onChange(event.target.value)} />,
}));
vi.mock('../../../../src/components/RichTextEditor', () => ({
  EMPTY_EDITOR_HTML: '<p></p>',
  RichTextEditor: ({ content, onChange }: { content: string; onChange: (html: string, text: string) => void }) =>
    <textarea className="ProseMirror" value={content} onChange={(event) => onChange(event.target.value, event.target.value)} />,
}));
vi.mock('../../../../src/components/QuotedOriginalPreview', () => ({ QuotedOriginalPreview: () => null, QuotedOriginalToggle: () => null }));
vi.mock('../../../../src/components/SandboxedEmailBody', () => ({ SandboxedEmailBody: () => null }));
vi.mock('../../../../src/components/SmtpNotConfiguredBanner', () => ({ SmtpNotConfiguredBanner: () => null }));

const { useEmailStore } = await import('../../../../src/store/email-store');
const { ComposeEmail } = await import('../../../../src/components/ComposeEmail');
const { InlineReply } = await import('../../../../src/components/InlineReply');
const { InlineForward } = await import('../../../../src/components/InlineForward');
const { replyRecipients } = await import('../../../../src/utils/reply-recipients');
const { useKeyboardShortcuts } = await import('../../../../src/hooks/useKeyboardShortcuts');
const { openAnswerPopup } = await import('../../../../src/store/popup-answer');
const { messagesDeleted } = await import('../../../../src/store/deleted-drafts');
const { popupHoldsDraft } = await import('../../../../src/utils/popup-draft');

const store = () => useEmailStore.getState() as unknown as EmailStore;
const work = { id: 'work', email: 'me@work.test' } as StoredAccount;
const home = { id: 'home', email: 'me@home.test' } as StoredAccount;
const config = (username: string) => ({ username }) as EmailStore['imapConfig'];
const save = vi.fn();
const remove = vi.fn();
const RECEIVED: ReplySource = {
  id: 'row-1', messageId: '<received@test>', threadId: 'thread-1', subject: 'Quote', fromAddress: 'client@example.test',
  fromName: 'Client', toAddress: 'me@work.test', ccAddress: null, date: 1_760_000_000, cleanBody: 'Please quote.', rawBody: null,
};

/** App's own expression for the popup (App.tsx, "Compose Email Modal"). */
function Popup() {
  const { compose, restoreDraft, clearRestoreDraft, closeCompose } = useEmailStore() as unknown as EmailStore;
  return compose.isOpen ? (
    <ComposeEmail
      mode={compose.mode} replyToEmail={compose.replyToEmail} draftBody={compose.draftBody}
      draft={compose.draft ?? (restoreDraft?.isInline === false ? restoreDraft : undefined)}
      openedItself={compose.openedItself}
      onClose={() => { clearRestoreDraft(); closeCompose(); }}
    />
  ) : null;
}
const mountPopup = () => {
  const view = render(<Popup />);
  act(() => store().openCompose('new'));
  return {
    view,
    text: () => view.find('.ProseMirror') as HTMLTextAreaElement,
    field: (name: string) => view.find(`[data-field="${name}"]`) as HTMLInputElement,
    subject: () => view.find('[data-compose-subject]') as HTMLInputElement,
  };
};
const write = (popup: ReturnType<typeof mountPopup>) => {
  typeInto(popup.field('Recipients'), 'friend@example.test');
  typeInto(popup.subject(), 'Holiday');
  typeInto(popup.text(), '<p>Half a letter</p>');
};
const undone: RestoreDraft = {
  to: 'undone@example.test', cc: '', subject: 'Undone', htmlContent: '<p>Undone text</p>', attachments: [], replyToEmail: undefined,
  mode: 'new', isInline: false, draftMessageId: '<undone@test>', accountId: 'work', unsaved: true,
};
const undo = async () => {
  useEmailStore.setState({ pendingSend: { sendId: 7, accountId: 'work', timeoutId: 0, optimisticEmailId: 'sent-1', undoDelayMs: 5000, draft: undone } } as never);
  await act(async () => { await store().undoSend(); });
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  h.send.mockResolvedValue(undefined);
  let saved = 0;
  save.mockImplementation(async () => ({ success: true, messageId: `<saved-${++saved}@test>` }));
  remove.mockResolvedValue({ success: true });
  useEmailStore.setState({ compose: { isOpen: false, mode: 'new' }, restoreDraft: null, pendingSend: null, emails: [],
    accounts: [work, home], activeAccountId: 'work', imapConfig: config('me@work.test') } as never);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    drafts: { save, delete: remove }, smtp: { cancelSend: vi.fn(async () => ({ cancelled: true })) }, agent: {},
  } });
});
afterEach(async () => {
  cleanup();
  await settle();
  Reflect.deleteProperty(window, 'electronAPI');
});

describe('a popup asked to show another message', () => {
  // Breaks (compose-2): a popup reply saved because another message took its place
  // is filed as a loose message, not in the conversation it answers.
  it('saves a replaced reply into the conversation it answers', async () => {
    useEmailStore.setState({ emails: [{ id: 'row-1', messageId: '<received@test>', threadId: 'thread-1' }] } as never);
    const popup = mountPopup();
    act(() => store().openCompose('reply', { ...RECEIVED, messageId: undefined, threadId: undefined } as never));
    typeInto(popup.text(), '<p>Half an answer</p>');
    // The list moved on to another folder meanwhile.
    act(() => useEmailStore.setState({ emails: [] } as never));
    act(() => store().openCompose('new'));
    await settle();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ inReplyTo: '<received@test>', threadId: 'thread-1', subject: 'Re: Quote' }));
  });

  // Breaks (compose-8): a reply from the popup goes to the sender although the message
  // asks for answers elsewhere, or goes there without a word.
  it('answers where the message asks, and says so for as long as it does', () => {
    useEmailStore.setState({ emails: [{ id: 'row-1', replyTo: 'desk@elsewhere.test' }] } as never);
    const popup = mountPopup();
    const note = () => popup.view.find('[role="note"]')?.textContent ?? null;
    expect(note()).toBeNull();
    act(() => store().openCompose('reply', RECEIVED as never));
    expect(popup.field('Recipients').value).toBe('desk@elsewhere.test');
    expect(note()).toContain('goes to desk@elsewhere.test');
    fire(popup.view.find('[aria-label="Full screen"]'), 'click');
    expect(note()).toContain('goes to desk@elsewhere.test');
    typeInto(popup.field('Recipients'), 'client@example.test');
    expect(note()).toBeNull();
    act(() => store().openCompose('forward', RECEIVED as never));
    typeInto(popup.field('Recipients'), 'desk@elsewhere.test');
    expect(note()).toBeNull();
  });

  // Breaks (compose-19): the user finds out from the recipient which name, or none, their mail carries.
  it.each([['one account', [work]], ['several accounts', [work, home]]])('says which name recipients see, with %s', (_name, accounts) => {
    localStorage.setItem('sarvinbox-settings', JSON.stringify({ profileName: 'Asha Rao' }));
    useEmailStore.setState({ accounts } as never);
    const popup = mountPopup();
    expect(popup.view.container.textContent).toContain('Recipients see: Asha Rao <me@work.test>');
    expect(popup.view.container.textContent!.includes('From:')).toBe(accounts.length > 1);
    fire(popup.view.find('[aria-label="Full screen"]'), 'click');
    expect(popup.view.container.textContent).toContain('Recipients see: Asha Rao <me@work.test>');
    // A reply and a forward in the conversation say the same.
    for (const box of [<InlineReply replyToEmail={RECEIVED} mode="reply" onClose={vi.fn()} onModeChange={vi.fn()} />, <InlineForward forwardEmail={RECEIVED as never} onClose={vi.fn()} />]) {
      const inline = render(box);
      expect(inline.container.textContent).toContain('Recipients see: Asha Rao <me@work.test>');
      expect(inline.container.textContent).not.toContain('From:');
      inline.unmount();
    }
  });

  // Breaks: a popup forward saved as a draft holds the note alone, without the
  // message being forwarded; an untouched one leaves a draft behind.
  it('saves a replaced forward with the message it forwards', async () => {
    const popup = mountPopup();
    act(() => store().openCompose('forward', RECEIVED));
    act(() => store().openCompose('forward', RECEIVED));
    await settle();
    expect(save).not.toHaveBeenCalled();
    typeInto(popup.text(), '<p>See below</p>');
    act(() => store().openCompose('new'));
    await settle();
    const saved = save.mock.calls[0]![0];
    expect(saved).toMatchObject({ subject: 'Fwd: Quote', inReplyTo: undefined, threadId: undefined });
    expect(saved.htmlBody).toMatch(/^<p>See below<\/p>[\s\S]*Forwarded Message[\s\S]*Please quote\./);
  });

  const requests: [string, () => void | Promise<void>, string][] = [
    ['a forward shortcut', () => act(() => store().openCompose('forward', RECEIVED)), 'Fwd: Quote'],
    ['a new message', () => act(() => store().openCompose('new')), ''],
    ['a clicked draft', () => act(() => store().editDraftInComposer({ to: 'draft@example.test', subject: 'Clicked', htmlContent: '<p>Clicked text</p>', draftMessageId: '<clicked@test>' })), 'Clicked'],
    ['Undo of an earlier send', undo, 'Undone'],
  ];

  // Breaks (compose-2): the shortcut blanks the letter being written, or the
  // clicked draft never opens and its text is lost instead.
  it.each(requests)('saves the open text as a draft and then shows %s', async (_name, request, subject) => {
    const popup = mountPopup();
    write(popup);
    await request();
    await settle();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      to: 'friend@example.test', subject: 'Holiday', htmlBody: '<p>Half a letter</p>', accountId: 'work',
    }));
    expect(popup.view.all('[data-compose-subject]')).toHaveLength(1);
    expect(popup.subject().value).toBe(subject);
    expect(popup.text().value).not.toContain('Half a letter');
  });

  // Breaks: discarding or sending the message on screen deletes the draft that
  // was open before it.
  it('cleans up only the draft it shows', async () => {
    const popup = mountPopup();
    write(popup);
    act(() => store().editDraftInComposer({ to: 'draft@example.test', subject: 'Clicked', htmlContent: '<p>Clicked text</p>', draftMessageId: '<clicked@test>', accountId: 'home' }));
    await settle();
    fire(popup.view.all('button').find((button) => button.textContent === 'Send') ?? null, 'click');
    await settle();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({
      to: ['draft@example.test'], accountId: 'home', draftCleanup: expect.objectContaining({ messageId: '<clicked@test>', accountId: 'home' }),
    }));
    expect(remove).not.toHaveBeenCalled();
  });

  // Breaks: pressing Compose after an Undo shows the undone message again
  // instead of an empty one, and a later Undo of an inline reply takes the
  // popup's draft away from under it.
  it('gives an undone popup message to one composer only', async () => {
    const popup = mountPopup();
    await undo();
    expect(popup.subject().value).toBe('Undone');
    useEmailStore.setState({ restoreDraft: { ...undone, isInline: true } } as never);
    await settle();
    fire(popup.view.all('button').find((button) => button.textContent === 'Send') ?? null, 'click');
    await settle();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ draftCleanup: expect.objectContaining({ messageId: '<undone@test>' }) }));

    useEmailStore.setState({ restoreDraft: undone } as never);
    act(() => store().openCompose('new'));
    expect(popup.subject().value).toBe('');
    expect(store().restoreDraft).toBeNull();
  });

  // Breaks: opening the popup throws away an inline reply that Undo is putting back.
  it('leaves an inline draft that Undo is restoring alone', () => {
    useEmailStore.setState({ restoreDraft: { ...undone, isInline: true } } as never);
    mountPopup();
    expect(store().restoreDraft).toMatchObject({ isInline: true });
  });
});

describe('the popup and the row of its own draft', () => {
  type Saved = { messageId: string; threadId?: string; composeId?: string };
  let saved: ((data: Saved) => void) | undefined;
  beforeEach(() => {
    saved = undefined;
    Object.assign(window.electronAPI.drafts, { onSaved: (callback: (data: Saved) => void) => { saved = callback; return () => { saved = undefined; }; } });
  });
  const composeIdOfSave = () => save.mock.calls[0]![0].composeId as string;
  const minimize = (popup: ReturnType<typeof mountPopup>) => fire(popup.view.find('[aria-label="Minimize"]'), 'click');
  const isMinimized = (popup: ReturnType<typeof mountPopup>) => !!popup.view.find('[aria-label="Expand"]');
  const ask = (messageId: string | null | undefined, takesCursor = true) => { let answer = false; act(() => { answer = popupHoldsDraft(messageId, takesCursor); }); return answer; };

  // THE regression: a click on the row of the message in the popup rebuilt the window from
  // the stored copy: the words typed since the last save were gone from it, and one message
  // became two drafts. Now the window says that this is its own, and comes forward.
  it('knows the draft it was opened from, and comes forward minimized or not', async () => {
    const popup = mountPopup();
    act(() => store().editDraftInComposer({ to: 'draft@example.test', subject: 'Clicked', htmlContent: '<p>Clicked text</p>', draftMessageId: '<clicked@test>' }));
    await settle();
    minimize(popup);
    expect(isMinimized(popup)).toBe(true);
    expect(ask('<clicked@test>')).toBe(true);
    expect(isMinimized(popup)).toBe(false);
    expect(ask('<clicked@test>')).toBe(true);
  });

  // Breaks: Delete goes on to the draft that is in the popup, and the next key,
  // meant for the mail or for Undo, is typed into it.
  it.each([[true, true], [false, false]])('takes the cursor only when it was asked for (%s)', async (takesCursor, inText) => {
    const popup = mountPopup();
    act(() => store().editDraftInComposer({ to: 'draft@example.test', subject: 'Clicked', htmlContent: '<p>Clicked text</p>', draftMessageId: '<clicked@test>' }));
    await settle();
    minimize(popup);
    (document.activeElement as HTMLElement | null)?.blur();
    expect(ask('<clicked@test>', takesCursor)).toBe(true);
    expect(isMinimized(popup)).toBe(false);
    expect(document.activeElement === popup.text()).toBe(inText);
  });

  // THE regression, seen in the running app only: the cursor was asked for before
  // the window was drawn. Its text was still hidden, and took none.
  it('takes the cursor when its text is on screen, not before', async () => {
    const popup = mountPopup();
    act(() => store().editDraftInComposer({ to: 'draft@example.test', subject: 'Clicked', htmlContent: '<p>Clicked text</p>', draftMessageId: '<clicked@test>' }));
    await settle();
    minimize(popup);
    const hiddenAtFocus: boolean[] = [];
    vi.spyOn(popup.text(), 'focus').mockImplementation(() => { hiddenAtFocus.push(isMinimized(popup)); });
    // A frame that comes before React has drawn the window.
    vi.stubGlobal('requestAnimationFrame', (draw: FrameRequestCallback) => { draw(0); return 0; });
    try {
      expect(ask('<clicked@test>')).toBe(true);
      expect(hiddenAtFocus).toEqual([false]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Breaks: as above, for a draft that opens in a window of its own; or a draft
  // the user did click, and the next one written, leave the cursor nowhere.
  it('a draft that opens by itself leaves the cursor where it is, and only that one', async () => {
    const popup = mountPopup();
    const draft = { to: 'draft@example.test', subject: 'By itself', htmlContent: '<p>Text</p>', draftMessageId: '<itself@test>' };
    const takesCursor = () => popup.field('Recipients').dataset.takesCursor;
    act(() => store().editDraftInComposer(draft, { openedItself: true }));
    await settle();
    expect(popup.subject().value).toBe('By itself');
    expect(takesCursor()).toBe('false');
    act(() => store().editDraftInComposer({ ...draft, draftMessageId: '<clicked@test>' }));
    await settle();
    expect(takesCursor()).toBe('true');
    act(() => store().editDraftInComposer(draft, { openedItself: true }));
    act(() => store().openCompose('new'));
    await settle();
    expect(takesCursor()).toBe('true');
  });

  // Breaks: another draft of the list cannot be opened while a message is in the popup.
  it.each(['<another@test>', '', null, undefined])('does not claim another draft (%s), and stays minimized', async (messageId) => {
    const popup = mountPopup();
    write(popup);
    minimize(popup);
    expect(ask(messageId)).toBe(false);
    expect(isMinimized(popup)).toBe(true);
  });

  // Breaks: the row main listed before its upload ended is not known yet, and a click on it
  // still takes the window back; or the row of another composer's message is claimed.
  it('knows the row of a save that is still uploading, but no other message\'s', async () => {
    vi.useFakeTimers();
    try {
      let answer!: (result: unknown) => void;
      save.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      const popup = mountPopup();
      write(popup);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(save).toHaveBeenCalledOnce();
      act(() => { saved!({ messageId: '<row@test>', composeId: composeIdOfSave() }); saved!({ messageId: '<other@test>', composeId: 'someone-else' }); saved!({ messageId: '<agent@test>' }); });
      expect([ask('<row@test>'), ask('<other@test>'), ask('<agent@test>')]).toEqual([true, false, false]);
      // The answer names it too, and the copy before the next save stays known: the list can still show it.
      await act(async () => { answer({ success: true, messageId: '<first@test>' }); });
      typeInto(popup.text(), '<p>More of the letter</p>');
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(save).toHaveBeenCalledTimes(2);
      expect([ask('<first@test>'), ask('<saved-1@test>')]).toEqual([true, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Breaks: a closed window still claims its draft, which can never be opened again.
  it('lets go of its draft when it closes, and when another message takes the window', async () => {
    const popup = mountPopup();
    act(() => store().editDraftInComposer({ to: 'draft@example.test', subject: 'Clicked', htmlContent: '<p>Clicked text</p>', draftMessageId: '<clicked@test>' }));
    act(() => store().editDraftInComposer({ to: 'next@example.test', subject: 'Next', htmlContent: '<p>Next text</p>', draftMessageId: '<next@test>' }));
    await settle();
    expect([ask('<clicked@test>'), ask('<next@test>')]).toEqual([false, true]);
    popup.view.unmount();
    expect(ask('<next@test>')).toBe(false);
  });
});

describe('what a composer says it is sending', () => {
  const send = async (view: ReturnType<typeof render>) => {
    typeInto(view.find('[data-field="Recipients"]'), 'friend@example.test');
    typeInto(view.find('.ProseMirror'), '<p>See below</p>');
    fire(view.all('button').find((button) => button.textContent === 'Send') ?? null, 'click');
    await settle();
    return h.send.mock.calls[0]![0];
  };

  // Breaks (compose-3): main takes a forward for an answer and deletes the
  // unsent reply in the same conversation.
  it('names a forward from the popup, and only its own draft', async () => {
    const view = render(<ComposeEmail mode="forward" replyToEmail={RECEIVED} draft={{ ...undone, threadId: 'thread-1' }} onClose={vi.fn()} />);
    const options = await send(view);
    expect(options).toMatchObject({ kind: 'forward', draftCleanup: { messageId: '<undone@test>' } });
    expect(options.draftCleanup.threadId).toBeUndefined();
  });

  // Breaks: as above, for the forward written under the message.
  it('names an inline forward', async () => {
    const view = render(<InlineForward forwardEmail={RECEIVED} draft={undone} onClose={vi.fn()} />);
    expect(await send(view)).toMatchObject({ kind: 'forward', draftCleanup: { messageId: '<undone@test>', accountId: 'work' } });
  });

  // Breaks: an answer no longer clears the conversation's older draft.
  it.each([['reply' as const, 'reply'], ['replyAll' as const, 'reply'], ['new' as const, undefined]])('calls a popup %s a %s', async (mode, kind) => {
    const view = render(<ComposeEmail mode={mode} replyToEmail={mode === 'new' ? undefined : RECEIVED} onClose={vi.fn()} />);
    expect((await send(view)).kind).toBe(kind);
  });
});

describe('a popup reply to a row that was never opened (Shift+A)', () => {
  const ROW = { ...RECEIVED, rawBody: '<p>Please quote.</p>', accountId: 'work', tags: '|INBOX|' };
  const views: [string, object, string][] = [
    ['the folder list', { emails: [ROW] }, 'work'],
    ['search results', { searchQuery: 'quote', searchResults: [ROW] }, 'work'],
    ['a section of the inbox', { sectionData: { unread: { emails: [ROW] } } }, 'work'],
    ['search results, a mail of the other account', { searchQuery: 'quote', searchResults: [{ ...ROW, accountId: 'home' }] }, 'home'],
  ];
  const answer = async (state: object, accountId: string) => {
    useEmailStore.setState({ searchQuery: '', searchResults: [], sectionData: {}, ...state } as never);
    const popup = mountPopup();
    act(() => store().closeCompose());
    await act(async () => { await openAnswerPopup('replyAll', { ...ROW, accountId } as never); });
    typeInto(popup.text(), '<p>Half an answer</p>');
    return popup;
  };

  // Breaks: the unsent answer is saved with the row id as In-Reply-To and no
  // conversation: a loose message in Drafts, and nothing under the mail it answers.
  it.each(views)('from %s is saved into the conversation it answers', async (_where, state, accountId) => {
    await answer(state, accountId);
    act(() => store().openCompose('new'));
    await settle();
    expect(save.mock.calls[0]![0]).toMatchObject({ inReplyTo: '<received@test>', threadId: 'thread-1', accountId });
  });

  // Breaks: the answer goes out naming a row id, and the recipient sees a new conversation.
  it.each(views)('from %s is sent as an answer to that message', async (_where, state, accountId) => {
    const popup = await answer(state, accountId);
    fire(popup.view.all('button').find((button) => button.textContent === 'Send') ?? null, 'click');
    await settle();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ inReplyTo: '<received@test>', accountId, kind: 'reply' }));
  });
});

describe('a popup whose saved draft is deleted in the Drafts list', () => {
  const pressEscape = async (popup: ReturnType<typeof mountPopup>) => {
    popup.text().focus();
    await act(async () => { popup.text().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  };
  /** Written, autosaved, and `more` typed after that; then its draft is deleted. */
  const deleted = async (more: string | null) => {
    vi.useFakeTimers();
    const popup = mountPopup();
    write(popup);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_500); });
    vi.useRealTimers();
    expect(save).toHaveBeenCalledTimes(1);
    if (more) typeInto(popup.text(), more);
    let ended!: (gone: boolean) => void;
    act(() => { ended = messagesDeleted(['<saved-1@test>']); });
    return { popup, ended };
  };

  // Breaks: Escape, then "Save draft", closes the composer and saves nothing. Whether
  // the deletion stands, was undone or is still open, and whether anything was typed
  // since the last save: the answer was to save it.
  it.each([
    ['text typed since the last save, Undo still on offer', '<p>And one more paragraph</p>', null],
    ['text typed since the last save, deleted for good', '<p>And one more paragraph</p>', true],
    ['text typed since the last save, deletion undone', '<p>And one more paragraph</p>', false],
    ['nothing typed since the last save, deleted for good', null, true],
    ['nothing typed since the last save, Undo still on offer', null, null],
  ])('"Save draft" saves the message: %s', async (_name, more, how) => {
    const { popup, ended } = await deleted(more);
    if (how !== null) { ended(how); await settle(); }
    await pressEscape(popup);
    const answer = popup.view.all('button').filter((button) => button.textContent === 'Save draft');
    expect(answer).toHaveLength(1);
    fire(answer[0]!, 'click');
    await settle();
    expect(popup.view.find('.ProseMirror')).toBeNull();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]![0].htmlBody).toBe(more ?? '<p>Half a letter</p>');
  });
});

describe('switching account while writing', () => {
  const switchTo = (account: StoredAccount) => act(() => {
    useEmailStore.setState({ activeAccountId: account.id, imapConfig: config(account.email) } as never);
  });

  // Breaks (compose-2): a look at the other mailbox blanks the letter, or sends
  // it from the other address.
  it('keeps the text, the people and the sending account', async () => {
    const popup = mountPopup();
    write(popup);
    expect(popup.view.container.textContent).toContain('me@work.test');
    switchTo(home);
    expect(popup.text().value).toBe('<p>Half a letter</p>');
    expect(popup.field('Recipients').value).toBe('friend@example.test');
    expect(popup.view.container.textContent).toContain('me@work.test');
    expect(popup.view.container.textContent).not.toContain('me@home.test');
    fire(popup.view.all('button').find((button) => button.textContent === 'Send') ?? null, 'click');
    await settle();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'work' }));
  });

  // Breaks: an inline reply closed by the switch is saved into the other
  // account's Drafts, where its conversation does not exist.
  it('saves an inline reply into the account it was opened in', async () => {
    const view = render(<InlineReply replyToEmail={RECEIVED} mode="reply" onClose={vi.fn()} onModeChange={vi.fn()} />);
    typeInto(view.find('.ProseMirror'), '<p>An answer</p>');
    switchTo(home);
    view.unmount();
    await settle();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ htmlBody: '<p>An answer</p>', threadId: 'thread-1', accountId: 'work' }));
  });

  // Breaks: with one account and no alias, every message carries a From line
  // that says nothing.
  it('shows no From line when there is nothing to tell apart', () => {
    useEmailStore.setState({ accounts: [work] } as never);
    const popup = mountPopup();
    expect(popup.view.container.textContent).not.toContain('From:');
  });
});

describe('an inline reply that is handed another draft', () => {
  // Breaks: Undo of an earlier reply shows nothing while a new one is being
  // written, and Discard then deletes the undone one.
  it('saves what is being written and opens the undone text', async () => {
    const reply = (draft?: object) => <InlineReply replyToEmail={RECEIVED} mode="reply" onClose={vi.fn()} onModeChange={vi.fn()} draft={draft as never} />;
    const view = render(reply());
    typeInto(view.find('.ProseMirror'), '<p>A second answer</p>');
    const draft = { ...undone, htmlContent: '<p>The undone answer</p>' };
    view.rerender(reply(draft));
    await settle();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ htmlBody: '<p>A second answer</p>' }));
    expect((view.find('.ProseMirror') as HTMLTextAreaElement).value).toBe('<p>The undone answer</p>');

    // The reader drops the draft once it has been read: the text must stay.
    typeInto(view.find('.ProseMirror'), '<p>The undone answer, edited</p>');
    view.rerender(reply(undefined));
    expect((view.find('.ProseMirror') as HTMLTextAreaElement).value).toBe('<p>The undone answer, edited</p>');
  });
});

describe('Escape, with the mailbox keys of the app listening too', () => {
  function Shell() {
    useKeyboardShortcuts({ setActiveSection: vi.fn(), focusSearch: vi.fn() });
    return <><main tabIndex={-1} /><Popup /></>;
  }
  const selectEmail = vi.fn();
  const open = () => {
    selectEmail.mockClear();
    useEmailStore.setState({ selectedEmailId: 'row-1', searchQuery: '', selectEmail } as never);
    const view = render(<Shell />);
    act(() => store().openCompose('new'));
    typeInto(view.find('.ProseMirror'), '<p>Half a letter</p>');
    const escape = (target: Element | null) => fire(target, 'keydown', { key: 'Escape' });
    return { view, escape };
  };

  // Breaks (compose-1): Escape in the message list, or with the message put away
  // at the bottom of the window, closes the message without the question, and
  // whoever wanted to discard or keep it is not asked.
  it.each(['the cursor outside it', 'it minimized'])('leaves the popup open with %s', async (where) => {
    const { view, escape } = open();
    if (where === 'it minimized') fire(view.find('[aria-label="Minimize"]'), 'click');
    escape(where === 'it minimized' ? view.find('[aria-label="Expand"]') : view.find('main'));
    await settle();
    expect(store().compose.isOpen).toBe(true);
    // From the list the key goes to the mailbox. The title bar of a minimized
    // message is neither: a key pressed there does nothing to the mail behind it.
    expect(selectEmail).toHaveBeenCalledTimes(where === 'it minimized' ? 0 : 1);
    if (where === 'it minimized') fire(view.find('[aria-label="Expand"]'), 'click');
    expect((view.find('.ProseMirror') as HTMLTextAreaElement).value).toBe('<p>Half a letter</p>');
  });

  // Breaks: Escape in the message closes the email behind it as well, or closes
  // the message without asking.
  it('asks about the message that holds the cursor, and nothing else happens', async () => {
    const { view, escape } = open();
    escape(view.find('.ProseMirror'));
    await settle();
    expect(view.all('[role="dialog"]')).toHaveLength(1);
    expect(store().compose.isOpen).toBe(true);
    expect(selectEmail).not.toHaveBeenCalled();
  });
});

describe('who a reply in the popup goes to', () => {
  const sales = { ...work, identities: ['me@work.test', 'sales@work.test'] } as StoredAccount;
  /** The popup answering `source`, a work message, while the private account is active. */
  const answer = (mode: 'reply' | 'replyAll', source: Partial<ReplySource>) => {
    useEmailStore.setState({ accounts: [sales, home], activeAccountId: 'home', imapConfig: config('me@home.test') } as never);
    const view = render(<Popup />);
    act(() => store().openCompose(mode, { ...RECEIVED, accountId: 'work', ...source }));
    const value = (name: string) => (view.find(`[data-field="${name}"]`) as HTMLInputElement | null)?.value;
    return { to: value('Recipients'), cc: value('Cc recipients') };
  };

  // Breaks (compose-18): Reply all copies the user's own alias, and leaves out
  // their other account although the sender wrote to it on purpose.
  it('is everyone but the account that answers and its aliases', () => {
    expect(answer('replyAll', { toAddress: 'me@work.test, Sales@work.test, me@home.test', ccAddress: 'team@example.test, CLIENT@example.test' }))
      .toEqual({ to: 'Client <client@example.test>', cc: 'me@home.test, team@example.test' });
  });

  // Breaks: answering one's own sent message writes to oneself.
  it.each([['reply', undefined], ['replyAll', 'team@example.test']] as const)('is the people written to, for %s on an own message', (mode, cc) => {
    expect(answer(mode, { fromAddress: 'sales@work.test', toAddress: 'client@example.test', ccAddress: 'team@example.test' }))
      .toEqual({ to: 'client@example.test', cc });
  });

  // Breaks: an empty Cc row opens on every reply to one person.
  it('opens no Cc row when nobody else is on it', () => {
    expect(answer('replyAll', {})).toEqual({ to: 'Client <client@example.test>', cc: undefined });
  });

  // Breaks: a popup reply never sees the Reply-To of the message, because
  // whoever opened the popup did not hand it over.
  it('is asked with the Reply-To of the stored message', () => {
    useEmailStore.setState({ emails: [{ id: 'row-1', replyTo: 'answers@example.test', fromAddress: 'stale@example.test' }] } as never);
    answer('reply', {});
    expect(replyRecipients).toHaveBeenLastCalledWith(expect.objectContaining({ replyTo: 'answers@example.test', fromAddress: 'client@example.test' }),
      'reply', 'me@work.test', sales.identities);
  });

  // Breaks: with no account known yet, or one that is gone, the active login is
  // taken for the owner of a message it does not own.
  it.each([['no account is known', undefined, 'me@home.test'], ['its account is gone', 'removed', '']])(
    'knows its own address when %s', (_name, accountId, own) => {
      useEmailStore.setState({ accounts: [], activeAccountId: null, imapConfig: config('me@home.test') } as never);
      render(<Popup />);
      act(() => store().openCompose('replyAll', { ...RECEIVED, accountId }));
      expect(vi.mocked(replyRecipients).mock.lastCall?.[2]).toBe(own);
    });
});
