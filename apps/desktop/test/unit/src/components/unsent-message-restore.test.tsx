// @vitest-environment happy-dom

import '../../../helpers/dompurify-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import type { EmailStore, StoredAccount } from '../../../../src/store/types';
import { act, cleanup, fire, render, settle, typeInto } from '../../../helpers/render';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(1_300) });

/**
 * Write, lose the app, start it again: the real composers, autosave, compose
 * slice, offer card and main's real journal over a fake database. Only the
 * editor, the recipient field and the rest of main are replaced.
 */
const h = vi.hoisted(() => ({ openThread: vi.fn(), protects: true }));
vi.mock('electron', () => ({
  app: { getPath: () => '/nowhere', getName: () => 'Test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => h.protects,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => Buffer.from(`${process.platform === 'linux' ? 'v11' : ''}${text}`, 'utf8'),
    decryptString: (sealed: Buffer) => sealed.toString('utf8').replace(/^v11/, ''),
  },
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  const { createComposeSlice } = await import('../../../../src/store/slices/compose-slice');
  return { useEmailStore: create((...args: unknown[]) => ({
    ...createComposeSlice(...(args as Parameters<typeof createComposeSlice>)),
    accounts: [], activeAccountId: null, viewAccountId: null, selectedVirtualFolder: null, imapConfig: null,
    emails: [], threadEmails: [], discardDraft: vi.fn(), openThread: h.openThread,
  })) };
});
vi.mock('../../../../src/services/ai-service', () => ({ getDefaultProvider: () => null }));
vi.mock('../../../../src/components/EmailInput', () => ({
  EmailInput: ({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder: string }) =>
    <input data-field={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />,
}));
vi.mock('../../../../src/components/RichTextEditor', () => ({
  EMPTY_EDITOR_HTML: '<p></p>',
  RichTextEditor: ({ content, onChange }: { content: string; onChange: (html: string, text: string) => void }) =>
    <textarea className="ProseMirror" value={content} onChange={(event) => onChange(event.target.value, event.target.value)} />,
}));
vi.mock('../../../../src/components/QuotedOriginalPreview', () => ({ QuotedOriginalPreview: () => null, QuotedOriginalToggle: () => null }));
vi.mock('../../../../src/components/SandboxedEmailBody', () => ({ SandboxedEmailBody: () => null }));
vi.mock('../../../../src/components/SmtpNotConfiguredBanner', () => ({ SmtpNotConfiguredBanner: () => null }));

const db = await import('../../../../electron/services/__testing__/fake-core-db');
const journal = await import('../../../../electron/services/compose-journal');
const { useEmailStore } = await import('../../../../src/store/email-store');
const { useConfirmStore } = await import('../../../../src/store/confirm-service');
const { useUnsentMessages, offerUnsentAgain } = await import('../../../../src/store/unsent-messages');
const { ComposeEmail } = await import('../../../../src/components/ComposeEmail');
const { InlineReply } = await import('../../../../src/components/InlineReply');
const { UnsentDraftRestore } = await import('../../../../src/components/UnsentDraftRestore');

const store = () => useEmailStore.getState() as unknown as EmailStore;
const work = { id: 'work', email: 'me@work.test', identities: ['sales@work.test'] } as StoredAccount;
const home = { id: 'home', email: 'me@home.test' } as StoredAccount;
const RECEIVED = {
  id: 'row-1', messageId: '<received@test>', threadId: 'thread-1', subject: 'Quote', fromAddress: 'client@example.test', fromName: 'Client',
  toAddress: 'me@work.test', ccAddress: null, date: 1_760_000_000, cleanBody: 'Please quote.', rawBody: '<p>Please quote.</p>',
  hasAttachments: true, attachmentNames: '["plan.pdf"]', attachmentSizes: '[3]',
};
const save = vi.fn();
const fetchBody = vi.fn();
const getThread = vi.fn();
const attachment = vi.fn();
const savedDraft = vi.fn();
/** Everything crosses the bridge as a copy, and a refusal as main words it. */
const bridge = <A extends unknown[], R>(fn: (...args: A) => R) => vi.fn(async (...args: A) => {
  try {
    return { success: true, data: structuredClone(fn(...structuredClone(args))) };
  } catch (error) {
    return { success: false, error: (error as Error).message };
  }
});

function App() {
  const { compose, restoreDraft, clearRestoreDraft, closeCompose } = useEmailStore() as unknown as EmailStore;
  return (<>
    {compose.isOpen && (
      <ComposeEmail
        mode={compose.mode} replyToEmail={compose.replyToEmail} draftBody={compose.draftBody}
        draft={compose.draft ?? (restoreDraft?.isInline === false ? restoreDraft : undefined)}
        onClose={() => { clearRestoreDraft(); closeCompose(); }}
      />
    )}
    <UnsentDraftRestore />
  </>);
}
const start = async () => { const view = render(<App />); await settle(); return view; };
type View = Awaited<ReturnType<typeof start>>;
const button = (view: View, name: string) => view.all('button').find((el) => el.textContent === name);
const press = async (view: View, name: string) => { fire(button(view, name)!, 'click'); await settle(); };
const field = (view: View, name: string) => view.find(`[data-field="${name}"]`) as HTMLInputElement;
const text = (view: View) => (view.find('.ProseMirror') as HTMLTextAreaElement).value;
/** The app is gone: no composer gets to save, and what it was on disk stays. */
const lose = async () => {
  const onDisk = new Map(db.state.blobs);
  save.mockResolvedValue({ success: false });
  cleanup();
  await settle();
  db.state.blobs.clear();
  onDisk.forEach((value, key) => db.state.blobs.set(key, value));
  save.mockClear();
  useEmailStore.setState({ compose: { isOpen: false, mode: 'new' }, restoreDraft: null } as never);
  useUnsentMessages.setState({ notice: null, changed: 0, onOffer: false });
};
const put = (over: Record<string, unknown> = {}) => journal.keepUnsentMessage({
  composeId: 'c-1', rev: 1, mode: 'new', to: 'friend@example.test', cc: '', bcc: '', subject: 'Holiday', htmlBody: '<p>Half</p>', attachments: [], accountId: 'work', ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  db.resetFakeCoreDb();
  for (const { composeId } of journal.listUnsentMessages()) journal.forgetUnsentMessage(composeId);
  h.protects = true;
  save.mockResolvedValue({ success: false });
  fetchBody.mockResolvedValue({ success: true, data: RECEIVED });
  getThread.mockResolvedValue({ success: true, data: [] });
  attachment.mockImplementation(async (_id: string, name: string) => (name === 'plan.pdf' ? { success: true, base64: 'YWJj' } : { success: false }));
  savedDraft.mockReturnValue(undefined);
  useUnsentMessages.setState({ notice: null, changed: 0, onOffer: false });
  useEmailStore.setState({ compose: { isOpen: false, mode: 'new' }, restoreDraft: null, accounts: [work, home], activeAccountId: 'work' } as never);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    composeJournal: {
      onKeepNow: vi.fn(),
      keep: bridge(journal.keepUnsentMessage), forget: bridge(journal.forgetUnsentMessage), list: bridge(journal.listUnsentMessages),
      open: bridge((id: string) => ({ ...journal.openUnsentMessage(id), savedDraft: savedDraft() })),
    },
    drafts: { save, delete: vi.fn(async () => ({ success: true })) },
    emails: { fetchBody, getThread, getAttachmentBase64: attachment },
    pgp: {
      composeDefaults: vi.fn(async () => ({ success: true, data: { hasOwnKey: true, signByDefault: false, autoEncrypt: false } })),
      resolveRecipients: vi.fn(async (list: string[]) => ({ success: true, data: list.map((email) => ({ email, status: 'known' })) })),
    },
    agent: {},
  } });
});
afterEach(async () => {
  cleanup();
  await settle();
  Reflect.deleteProperty(window, 'electronAPI');
});

describe('a message being written when the app goes', () => {
  // Breaks (lifecycle-1, compose-10): text, people, subject or the chosen
  // address are gone after a quit, an update or a crash.
  it('is offered at the next start and opens as it was left, from the same account', async () => {
    const first = await start();
    act(() => store().openCompose('new'));
    fire(first.find('select')!, 'focus');
    typeInto(field(first, 'Recipients'), 'friend@example.test');
    typeInto(first.find('[data-compose-subject]') as HTMLInputElement, 'Holiday');
    typeInto(first.find('.ProseMirror') as HTMLTextAreaElement, '<p>Half a <strong>letter</strong></p>');
    const from = first.find('select') as HTMLSelectElement;
    act(() => { from.value = 'sales@work.test'; from.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_100)); });
    await lose();

    // Another account is on screen by then.
    useEmailStore.setState({ activeAccountId: 'home' } as never);
    const next = await start();
    expect(next.container.textContent).toContain('You have an unsent message');
    expect(next.container.textContent).toContain('Holiday');
    expect(store().compose.isOpen).toBe(false);
    await press(next, 'Restore');
    expect(field(next, 'Recipients').value).toBe('friend@example.test');
    expect((next.find('[data-compose-subject]') as HTMLInputElement).value).toBe('Holiday');
    expect(text(next)).toBe('<p>Half a <strong>letter</strong></p>');
    expect((next.find('select') as HTMLSelectElement).value).toBe('sales@work.test');
    expect(next.container.textContent).not.toContain('unsent message');
    expect(journal.listUnsentMessages()).toHaveLength(1); // until it is saved, sent or discarded
    // …and its draft goes to the account it was written in.
    cleanup();
    await settle();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'work', subject: 'Holiday' }));
  });

  // Breaks: one press on X throws away what was written.
  it('stays kept when the offer is put away', async () => {
    put();
    const view = await start();
    fire(view.byLabel('Not now')!, 'click');
    expect(view.container.textContent).toBe('');
    expect(journal.listUnsentMessages()).toHaveLength(1);
  });

  // Breaks: closing "Attach again…" also puts the other unsent messages away, or
  // the other way round.
  it('and what the app has to say are closed one by one', async () => {
    put();
    const view = await start();
    act(() => useUnsentMessages.setState({ notice: 'Attach again before you send: lost.zip.' }));
    fire(view.byLabel('Close')!, 'click');
    expect(view.container.textContent).not.toContain('Attach again');
    expect(view.container.textContent).toContain('You have an unsent message');

    act(() => useUnsentMessages.setState({ notice: 'Attach again before you send: lost.zip.' }));
    fire(view.byLabel('Not now')!, 'click');
    expect(view.container.textContent).toBe('Attach again before you send: lost.zip.');
  });

  // Breaks (W30): "Use Inbox by default" opens over the card, or over the message just taken back.
  it.each([
    ['put away', 'Not now', false],
    ['taken back', 'Restore', true],
  ])('holds other questions of the start until it is %s', async (_how, answer, stillHeld) => {
    put();
    const view = render(<App />);
    expect(useUnsentMessages.getState().onOffer).toBe(true); // not known yet whether there is one
    await settle();
    expect(useUnsentMessages.getState().onOffer).toBe(true);
    fire(answer === 'Not now' ? view.byLabel(answer)! : button(view, answer)!, 'click');
    await settle();
    expect(useUnsentMessages.getState().onOffer).toBe(stillHeld);
  });

  // Breaks: the card lies over the Send button of the message it is about.
  it('is shown at the top of the window, away from every Send button', async () => {
    put();
    const view = await start();
    const card = view.find('[role="status"]')!;
    expect(card.className).toMatch(/\btop-4\b/);
    expect(card.className).not.toMatch(/\bbottom-/);
  });

  // Breaks: Discard loses it without asking, or it is offered again forever.
  it('is discarded only after a yes', async () => {
    put();
    put({ composeId: 'c-2', subject: 'Other' });
    const view = await start();
    expect(view.container.textContent).toContain('You have 2 unsent messages');
    await press(view, 'Discard');
    act(() => useConfirmStore.getState().resolve(false));
    await settle();
    expect(journal.listUnsentMessages()).toHaveLength(2);
    await press(view, 'Discard');
    act(() => useConfirmStore.getState().resolve(true));
    await settle();
    expect(journal.listUnsentMessages()).toHaveLength(1);
    expect(view.container.textContent).toContain('You have an unsent message');
  });

  // Breaks: a message whose draft could not be saved on closing vanishes until the next start; the one on screen is offered too.
  it('is offered in the same session when closing could not save it, but not while it is on screen', async () => {
    const view = await start();
    act(() => store().openCompose('new'));
    typeInto(view.find('.ProseMirror') as HTMLTextAreaElement, '<p>x</p>');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_100)); });
    act(() => offerUnsentAgain());
    await settle();
    expect(view.container.textContent).not.toContain('unsent message');
    act(() => store().closeCompose());
    await settle();
    expect(view.container.textContent).toContain('You have an unsent message');
  });

  // Breaks: before any account is there, the offer covers the first-run screens.
  it('waits for the accounts', async () => {
    put();
    useEmailStore.setState({ accounts: [] } as never);
    const view = await start();
    expect(view.container.textContent).toBe('');
    act(() => useEmailStore.setState({ accounts: [work] } as never));
    await settle();
    expect(view.container.textContent).toContain('unsent message');
  });
});

describe('what was chosen about encrypting and signing', () => {
  const toggle = (view: View, which: string) => view.find(`[data-pgp-toggle="${which}"]`);
  const pressed = (view: View) => ['encrypt', 'sign'].map((which) => toggle(view, which)?.getAttribute('aria-pressed'));

  // THE regression of WX-3: after a crash the message was encrypted again but no
  // longer signed, and nothing said so. What was switched off stays off.
  it.each([[false, 'true'], [true, 'false']])('is chosen again after a crash (signed by default: %s)', async (signByDefault, sign) => {
    (window.electronAPI.pgp as unknown as { composeDefaults: unknown }).composeDefaults = async () => ({ success: true, data: { hasOwnKey: true, signByDefault, autoEncrypt: false } });
    const first = await start();
    act(() => store().openCompose('new'));
    typeInto(first.find('.ProseMirror') as HTMLTextAreaElement, '<p>Secret</p>');
    await settle();
    for (const which of ['encrypt', 'sign']) { fire(toggle(first, which)!, 'click'); await settle(); }
    expect(pressed(first)).toEqual(['true', sign]);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_100)); });
    await lose();

    const next = await start();
    await press(next, 'Restore');
    await settle();
    expect(pressed(next)).toEqual(['true', sign]);
  });
});

describe('a reply or a forward', () => {
  // Breaks: a restored reply is a loose new message: no quote, no conversation, wrong mailbox.
  it('opens under its message, in its own mailbox, with everything it had', async () => {
    put({ mode: 'replyAll', inline: true, accountId: 'home', sourceEmailId: 'row-1', threadId: 'thread-1', bcc: 'boss@example.test', draftMessageId: '<d@test>', followUp: { afterSeconds: 60 }, encrypt: true });
    const opened = vi.fn();
    document.addEventListener('sarvinbox:open-mail', opened, { once: true });
    const view = await start();
    await press(view, 'Restore');
    expect(opened).toHaveBeenCalledOnce();
    expect(fetchBody).toHaveBeenCalledWith('row-1', 'home');
    expect(h.openThread).toHaveBeenCalledExactlyOnceWith('row-1', 'thread-1', 'home');
    expect(store().restoreDraft).toMatchObject({
      isInline: true, mode: 'replyAll', bcc: 'boss@example.test', composeId: 'c-1', draftMessageId: '<d@test>', unsaved: true, pgpEncrypted: true, followUp: { afterSeconds: 60 },
      replyToEmail: { id: 'row-1', messageId: '<received@test>', rawBody: '<p>Please quote.</p>', accountId: 'home' },
    });
  });

  // Breaks: the user chose to stay with their unsaved text in Settings, and the reply
  // opens behind that screen (App takes the event and runs nothing on "Cancel").
  it('opens nothing when the user stays on the screen they are on', async () => {
    put({ mode: 'reply', inline: true, sourceEmailId: 'row-1', threadId: 'thread-1' });
    document.addEventListener('sarvinbox:open-mail', (event) => event.preventDefault(), { once: true });
    const view = await start();
    await press(view, 'Restore');
    expect(h.openThread).not.toHaveBeenCalled();
    expect(store().restoreDraft ?? null).toBeNull();
  });

  // Breaks: without a connection a reply loses its conversation.
  it('finds its conversation while offline', async () => {
    fetchBody.mockRejectedValue(new Error('offline'));
    getThread.mockResolvedValue({ success: true, data: [{ id: 'other' }, RECEIVED] });
    put({ mode: 'reply', inline: true, sourceEmailId: 'row-1', threadId: 'thread-1' });
    const view = await start();
    await press(view, 'Restore');
    expect(store().restoreDraft).toMatchObject({ isInline: true, replyToEmail: { id: 'row-1' } });
  });

  // Breaks: the message it answered was deleted, and the text cannot be opened at all.
  it.each([['reply', 'The message you were answering could not be found'], ['forward', 'The message you were forwarding could not be found']])('whose message is gone (%s) opens as a new message and says so', async (mode, said) => {
    fetchBody.mockResolvedValue({ success: false });
    getThread.mockRejectedValue(new Error('gone'));
    put({ mode, inline: true, sourceEmailId: 'row-1', threadId: 'thread-1' });
    const view = await start();
    await press(view, 'Restore');
    expect(text(view)).toBe('<p>Half</p>');
    expect(view.container.textContent).toContain(said);
  });

  // Breaks: a popup forward comes back without the message it passes on, and is sent like that.
  it('from the popup keeps what it forwards, and its files', async () => {
    fetchBody.mockResolvedValue({ success: true, data: { ...RECEIVED, rawBody: '<p>Please quote.</p><img src="https://shop.test/a.png">' } });
    put({ mode: 'forward', sourceEmailId: 'row-1', attachments: [{ filename: 'plan.pdf', size: 3 }] });
    const view = await start();
    await press(view, 'Restore');
    expect(text(view)).toMatch(/^<p>Half<\/p>[\s\S]*Forwarded Message[\s\S]*Please quote\.<\/p><img src="https:\/\/shop\.test\/a\.png">/);
    expect(view.container.textContent).toContain('plan.pdf');
    expect(view.container.textContent).not.toContain('Attach again');
  });

  // Breaks: a popup reply loses the message it answers, so its reply starts a new conversation.
  it('from the popup answers the same message', async () => {
    put({ mode: 'reply', sourceEmailId: 'row-1', readReceipt: true });
    const view = await start();
    await press(view, 'Restore');
    expect(store().compose).toMatchObject({ mode: 'reply', replyToEmail: { id: 'row-1' } });
    expect(text(view)).toBe('<p>Half</p>');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_100)); });
    expect(journal.openUnsentMessage('c-1')).toMatchObject({ readReceipt: true, sourceEmailId: 'row-1', mode: 'reply' });
  });
});

describe('a forward of an encrypted message', () => {
  const openDraft = vi.fn();
  const restored = async () => {
    fetchBody.mockResolvedValue({ success: true, data: { ...RECEIVED, cleanBody: 'Encrypted message', rawBody: null, contentType: 'text', pgpStatus: 'encrypted', attachmentNames: '["encrypted.asc"]' } });
    (window.electronAPI.pgp as unknown as { openDraft: unknown }).openDraft = openDraft;
    put({ mode: 'forward', sourceEmailId: 'row-1', encrypt: false, attachments: [{ filename: 'plan.pdf', size: 3 }] });
    const view = await start();
    await press(view, 'Restore');
    return view;
  };

  // Breaks (EXT-P2): it comes back with the words "Encrypted message" for the
  // message it passes on, or with the lock off over its readable text.
  it('comes back with its text and files, and stays encrypted', async () => {
    openDraft.mockResolvedValue({ ok: true, contentType: 'html', body: '<p>The secret plan</p>', attachments: [{ filename: 'plan.pdf', content: 'YWJj', size: 3 }] });
    const view = await restored();
    expect(text(view)).toContain('The secret plan');
    expect(text(view)).not.toContain('Encrypted message');
    expect(view.container.textContent).toContain('plan.pdf');
    expect(view.find('[data-pgp-toggle="encrypt"]')?.getAttribute('aria-pressed')).toBe('true');
  });

  // Breaks: with the key locked the placeholder is sent on, and nobody says so.
  it('says when the message could not be opened', async () => {
    openDraft.mockResolvedValue({ ok: false, code: 'locked' });
    const view = await restored();
    expect(text(view)).not.toContain('Encrypted message');
    expect(view.container.textContent).toContain('The encrypted message you were forwarding could not be opened, so it is not included.');
    expect(view.container.textContent).toContain('Attach again before you send: plan.pdf.');
  });
});

describe('what could not be kept', () => {
  // Breaks: files the user attached are silently missing from the mail, or the
  // saved draft that still has them is replaced by one without.
  it('is named, and the saved draft that has more is left alone', async () => {
    savedDraft.mockReturnValue({ id: 'd-row', hasAttachments: true, attachmentNames: '["plan.pdf","lost.zip"]', attachmentSizes: '[3,9]' });
    put({ draftMessageId: '<d@test>', attachments: [{ filename: 'plan.pdf', size: 3 }, { filename: 'lost.zip', size: 9 }], picturesLeftOut: true });
    const view = await start();
    await press(view, 'Restore');
    expect(attachment).toHaveBeenCalledWith('d-row', 'plan.pdf', 'work');
    expect(view.container.textContent).toContain('plan.pdf');
    expect(view.container.textContent).toContain('Attach again before you send: lost.zip.');
    expect(view.container.textContent).toContain('The pictures in this message were too large to keep. They are still in its saved draft.');
    expect(store().restoreDraft).toMatchObject({ draftMessageId: undefined, unsaved: true });
  });

  // Breaks: the user is sent to look for a saved draft that does not exist.
  it('names no saved draft when there is none', async () => {
    put({ picturesLeftOut: true });
    const view = await start();
    await press(view, 'Restore');
    expect(view.container.textContent).toContain('too large to keep.');
    expect(view.container.textContent).not.toContain('saved draft');
  });

  // Breaks: restored in the same session, the message still knows its saved
  // draft, and the next save replaces the only copy that has the pictures.
  it('is not written over the saved draft of the same session', async () => {
    const view = await start();
    act(() => store().reopenMessage({ to: 'friend@example.test', cc: '', subject: 'Holiday', htmlContent: '<p>Half</p>', attachments: [], replyToEmail: undefined,
      mode: 'new', isInline: false, composeId: 'c-1', draftMessageId: '<d@test>', accountId: 'work', unsaved: true }));
    await settle();
    act(() => store().closeCompose());
    await settle();
    put({ rev: 99, draftMessageId: '<d@test>', picturesLeftOut: true });
    act(() => offerUnsentAgain());
    await settle();
    await press(view, 'Restore');
    save.mockResolvedValue({ success: true, messageId: '<new@test>' });
    typeInto(view.find('.ProseMirror') as HTMLTextAreaElement, '<p>Half a letter</p>');
    act(() => store().closeCompose());
    await settle();
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ composeId: 'c-1', htmlBody: '<p>Half a letter</p>' }));
    expect(window.electronAPI.drafts.delete).not.toHaveBeenCalled();
  });

  // Breaks: files of a draft saved encrypted are always lost.
  it('comes back from a draft saved encrypted', async () => {
    const openDraft = vi.fn(async () => ({ ok: true, contentType: 'html', body: '<p>x</p>', attachments: [{ filename: 'secret.pdf', content: 'YWJj', size: 3 }] }));
    Object.assign(window.electronAPI.pgp, { openDraft });
    savedDraft.mockReturnValue({ id: 'd-row', pgpStatus: 'encrypted' });
    put({ encrypt: true, draftMessageId: '<d@test>', attachments: [{ filename: 'secret.pdf', size: 3 }] });
    const view = await start();
    expect(view.container.textContent).toContain('Encrypted message');
    expect(view.container.textContent).not.toContain('Holiday');
    await press(view, 'Restore');
    expect(view.container.textContent).toContain('secret.pdf');
    expect(store().restoreDraft).toMatchObject({ draftMessageId: '<d@test>', pgpEncrypted: true });
  });

  // Breaks (CASA): an encrypted message is written down in the clear, or the
  // user is not told that it is not kept.
  it('is said while writing when an encrypted message has no safe place', async () => {
    h.protects = false;
    const view = await start();
    act(() => store().reopenMessage({ to: 'a@x.test', cc: '', subject: 's', htmlContent: '<p>x</p>', attachments: [], replyToEmail: undefined, mode: 'new', isInline: false, unsaved: true, pgpEncrypted: true }));
    await settle();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_100)); });
    expect(view.container.textContent).toContain('Save it as a draft before you close the app.');
    expect(journal.listUnsentMessages()).toEqual([]);
  });
});

// Breaks: the user is told twice in one breath to save it as a draft.
it('a message too long to keep is said once', async () => {
  const view = await start();
  act(() => store().openCompose('new'));
  typeInto(view.find('.ProseMirror') as HTMLTextAreaElement, 'x'.repeat(4_000_001));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_100)); });
  expect(view.find('[role="status"]')!.textContent).toBe('This message is too long to be kept while you write. Save it as a draft before you close the app.');
});

describe('a journal that does not answer', () => {
  // Breaks: an unreadable journal looks like an empty one, and the text is forgotten.
  it('is said to be unreadable, not empty', async () => {
    window.electronAPI.composeJournal.list = vi.fn(async () => ({ success: false, error: 'Could not read your unsent messages.' }));
    expect((await start()).container.textContent).toBe('Could not read your unsent messages.');
  });
  it('that fails outright breaks nothing', async () => {
    window.electronAPI.composeJournal.list = vi.fn(async () => { throw new Error('gone'); });
    expect((await start()).container.textContent).toBe('');
    expect(useUnsentMessages.getState().onOffer).toBe(false);
  });

  // Breaks: Restore does nothing, says nothing, and the message leaves the list.
  it.each([
    ['refuses', async () => ({ success: false, error: 'Unlock your keychain.' }), 'Unlock your keychain.'],
    ['fails', async () => { throw new Error('gone'); }, 'Could not open the unsent message.'],
  ])('keeps offering the message when opening it %s', async (_how, open, said) => {
    put();
    const view = await start();
    window.electronAPI.composeJournal.open = vi.fn(open as never);
    await press(view, 'Restore');
    expect(view.container.textContent).toContain(said);
    expect(button(view, 'Restore')).toBeTruthy();
    expect(store().compose.isOpen).toBe(false);
  });

  it('says when a message could not be discarded', async () => {
    put();
    const view = await start();
    window.electronAPI.composeJournal.forget = vi.fn(async () => ({ success: false }));
    await press(view, 'Discard');
    act(() => useConfirmStore.getState().resolve(true));
    await settle();
    expect(view.container.textContent).toContain('Could not discard the unsent message.');
    expect(button(view, 'Restore')).toBeTruthy();
  });
});

// Breaks: a reply in the box under a message is not kept, or comes back as another kind.
it('an inline reply is kept as what it is', async () => {
  const view = render(<InlineReply replyToEmail={RECEIVED as never} mode="reply" onClose={vi.fn()} onModeChange={vi.fn()} />);
  typeInto(view.find('.ProseMirror') as HTMLTextAreaElement, '<p>Yes</p>');
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_100)); });
  const [{ composeId }] = journal.listUnsentMessages();
  expect(journal.openUnsentMessage(composeId)).toMatchObject({ mode: 'reply', inline: true, sourceEmailId: 'row-1', threadId: 'thread-1', accountId: 'work', to: 'Client <client@example.test>', subject: 'Re: Quote', htmlBody: '<p>Yes</p>' });
});
