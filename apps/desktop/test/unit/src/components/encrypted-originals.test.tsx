// @vitest-environment happy-dom
import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp-failure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toForwardSource, type ForwardSource } from '../../../../src/utils/forward-quote';
import { toReplySource, type ReplySource } from '../../../../src/utils/reply-source';
import { act, cleanup, fire, render, settle, typeInto } from '../../../helpers/render';

// The three real composers over an encrypted message, whose stored row holds
// only a placeholder. What breaks if this file fails (EXT-P2): a forward goes
// out with the words "Encrypted message" and without the files its sender had
// just read, or the words of an encrypted message go out readable unasked.
const h = vi.hoisted(() => ({
  send: vi.fn(), autosave: vi.fn(), openDraft: vi.fn(), unlock: vi.fn(), listOwnKeys: vi.fn(), confirm: vi.fn(),
  pgp: { encrypt: true, plainChosen: false },
}));
vi.mock('../../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  return { useEmailStore: create(() => ({
    accounts: [{ id: 'work', email: 'me@work.test' }], activeAccountId: 'work', viewAccountId: null, selectedVirtualFolder: null,
    imapConfig: { username: 'me@work.test' }, sendEmail: h.send, discardDraft: vi.fn(),
  })) };
});
vi.mock('../../../../src/services/ai-service', () => ({ getDefaultProvider: () => null }));
vi.mock('../../../../src/hooks/useDraftAutosave', () => ({
  useDraftAutosave: (options: unknown) => { h.autosave(options); return { markDiscarded: () => undefined, markSent: () => undefined, closeAction: () => 'keep' }; },
}));
vi.mock('../../../../src/hooks/usePgpCompose', () => ({
  usePgpCompose: () => ({ state: { available: true, encrypt: h.pgp.encrypt, missing: [], request: { encrypt: h.pgp.encrypt, sign: false } }, settled: async () => true, plainChosen: h.pgp.plainChosen }),
}));
vi.mock('../../../../src/store/confirm-service', () => ({ requestConfirm: h.confirm }));
vi.mock('../../../../src/components/EmailInput', () => ({
  EmailInput: ({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder: string }) =>
    <input data-field={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />,
}));
vi.mock('../../../../src/components/RichTextEditor', () => ({
  EMPTY_EDITOR_HTML: '<p></p>',
  RichTextEditor: ({ content, onChange }: { content: string; onChange: (html: string, text: string) => void }) =>
    <textarea className="ProseMirror" value={content} onChange={(event) => onChange(`<p>${event.target.value}</p>`, event.target.value)} />,
}));
vi.mock('../../../../src/components/SandboxedEmailBody', () => ({ SandboxedEmailBody: () => null }));
vi.mock('../../../../src/components/SmtpNotConfiguredBanner', () => ({ SmtpNotConfiguredBanner: () => null }));

const { ComposeEmail } = await import('../../../../src/components/ComposeEmail');
const { InlineReply } = await import('../../../../src/components/InlineReply');
const { InlineForward } = await import('../../../../src/components/InlineForward');

const SEALED = {
  id: 'row-1', messageId: '<sealed@test>', threadId: 'thread-1', accountId: 'work', subject: 'Plan', fromAddress: 'client@example.test',
  fromName: 'Client', toAddress: 'me@work.test', ccAddress: null, date: 1_760_000_000, cleanBody: 'Encrypted message', rawBody: 'Encrypted message',
  contentType: 'text', pgpStatus: 'encrypted', hasAttachments: true, attachmentNames: '["encrypted.asc"]',
} satisfies ReplySource & ForwardSource;
const OPENED = { ok: true, contentType: 'html', body: '<p>The <b>secret</b> plan</p>', attachments: [{ filename: 'plan.pdf', content: 'JVBERg==', contentType: 'application/pdf', encoding: 'base64', size: 4 }] };
const onClose = vi.fn();
const popup = (mode: 'reply' | 'forward', draft?: object) => <ComposeEmail mode={mode} replyToEmail={SEALED} draft={draft} onClose={onClose} />;
const forwards = [
  ['the popup', () => popup('forward')],
  ['the box under the message', () => <InlineForward forwardEmail={SEALED} onClose={onClose} />],
] as const;
const replies = [
  ['the popup', () => popup('reply')],
  ['the box under the message', () => <InlineReply replyToEmail={SEALED} mode="reply" onClose={onClose} onModeChange={vi.fn()} />],
] as const;

type View = ReturnType<typeof render>;
const button = (view: View, text: string) => view.all('button').find((one) => one.textContent?.trim() === text) as HTMLButtonElement;
const payload = () => h.send.mock.calls[0][0] as { body: string; htmlBody: string; attachments: { filename: string; content: string }[] };
async function write(composer: () => React.JSX.Element): Promise<View> {
  const view = render(composer());
  await settle();
  const to = view.find('[data-field="Recipients"]');
  if (to) typeInto(to, 'colleague@example.test');
  typeInto(view.find('.ProseMirror')!, 'See below');
  await settle();
  return view;
}
const send = async (view: View) => {
  fire(view.find('.ProseMirror'), 'keydown', { key: 'Enter', metaKey: true });
  await settle();
};
const unlockWith = async (view: View, passphrase: string) => {
  typeInto(view.byLabel('Key passphrase'), passphrase);
  await act(async () => view.find('[data-quoted-original] form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  await settle();
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  h.pgp = { encrypt: true, plainChosen: false };
  h.send.mockResolvedValue(undefined);
  h.confirm.mockResolvedValue(false);
  h.openDraft.mockResolvedValue(OPENED);
  h.unlock.mockResolvedValue({ success: true });
  h.listOwnKeys.mockResolvedValue({ success: true, data: [{ fingerprint: 'A', unlocked: false }] });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true, value: { pgp: { openDraft: h.openDraft, unlock: h.unlock, listOwnKeys: h.listOwnKeys }, agent: {}, drafts: {}, emails: {} },
  });
});
afterEach(() => { cleanup(); Reflect.deleteProperty(window, 'electronAPI'); });

describe.each(forwards)('forwarding an encrypted message in %s', (_name, composer) => {
  // Breaks: the people it is forwarded to get "Encrypted message" and a sealed file nobody can open.
  it('sends its text and the files inside it', async () => {
    const view = await write(composer);
    await send(view);
    expect(payload().htmlBody).toContain('<p>The <b>secret</b> plan</p>');
    expect(payload().body).toContain('The secret plan');
    expect(payload().htmlBody).not.toContain('Encrypted message');
    expect(payload().attachments).toEqual([expect.objectContaining({ filename: 'plan.pdf', content: 'JVBERg==' })]);
    expect(h.openDraft).toHaveBeenCalledWith('row-1', 'work');
    // Undo gets the stored row, never a readable copy of the message in the store.
    expect(JSON.stringify(h.send.mock.calls[0][0].draft)).not.toContain('secret');
  });

  // Breaks: with the key locked the forward goes out empty, or can never be sent.
  it('asks for the passphrase first, and says when it did not open it', async () => {
    h.openDraft.mockResolvedValue({ ok: false, code: 'locked' });
    const view = await write(composer);
    expect(view.find('[data-quoted-original="locked"]')?.textContent).toContain('Unlock your key to include its text and files');
    expect(button(view, 'Send').disabled).toBe(true);
    await send(view);
    expect(h.send).not.toHaveBeenCalled();

    await unlockWith(view, 'wrong');
    expect(view.find('[data-quoted-original="locked"] form p')).not.toBeNull();

    h.openDraft.mockResolvedValue(OPENED);
    await unlockWith(view, 'right');
    expect(view.find('[data-quoted-original]')).toBeNull();
    await send(view);
    expect(payload().htmlBody).toContain('secret');
    expect(payload().attachments).toHaveLength(1);
  });

  // Breaks: a message that does not open is forwarded without itself, with no word about it.
  it('sends nothing when it does not open, and tries again on request', async () => {
    h.openDraft.mockRejectedValue(new Error('no answer'));
    const view = await write(composer);
    expect(view.find('[data-quoted-original="failed"]')?.textContent).toContain('This message cannot be forwarded yet');
    await send(view);
    expect(h.send).not.toHaveBeenCalled();
    h.openDraft.mockResolvedValue(OPENED);
    fire(button(view, 'Try again'), 'click');
    await settle();
    await send(view);
    expect(payload().htmlBody).toContain('secret');
  });

  // Breaks: a message its sender encrypted is passed on readable, by a lock that was simply off.
  it('asks before its words go out readable, and keeps no readable draft of them', async () => {
    h.pgp.encrypt = false;
    const view = await write(composer);
    expect(h.autosave.mock.lastCall![0]).toMatchObject({ meantEncrypted: true });
    await send(view);
    expect(h.confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: 'Send without encryption?' }));
    expect(h.send).not.toHaveBeenCalled();
    h.confirm.mockResolvedValue(true);
    await send(view);
    expect(payload().htmlBody).toContain('secret');
  });

  // Breaks: the user turned the lock off themselves, and is asked all the same.
  it('does not ask who already chose to send it readable', async () => {
    h.pgp = { encrypt: false, plainChosen: true };
    const view = await write(composer);
    await send(view);
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  // Breaks: the saved forward is the note alone, or holds the placeholder.
  it('gives the draft the opened message', async () => {
    await write(composer);
    const { composeForSave } = h.autosave.mock.lastCall![0] as { composeForSave: (note: string) => Promise<string> };
    expect(await composeForSave('<p>note</p>')).toContain('secret');
  });

  // Breaks: a forward closed while its original is still being opened is saved
  // with "Encrypted message" in place of it, and that is what comes back.
  it('makes a draft that is saved meanwhile wait for the opened message', async () => {
    let open!: (answer: unknown) => void;
    h.openDraft.mockImplementation(() => new Promise((resolve) => { open = resolve; }));
    await write(composer);
    const { composeForSave } = h.autosave.mock.lastCall![0] as { composeForSave: (note: string) => Promise<string> };
    const saved = composeForSave('<p>note</p>');
    open(OPENED);
    expect(await saved).toContain('secret');
  });

  // Breaks: the draft of a forward whose original does not open is written over
  // the good one of a moment ago, without the message it was made for.
  it('saves nothing in place of a message that does not open', async () => {
    h.openDraft.mockResolvedValue({ ok: false, code: 'failed' });
    await write(composer);
    const { composeForSave } = h.autosave.mock.lastCall![0] as { composeForSave: (note: string) => Promise<string> };
    await expect(composeForSave('<p>note</p>')).rejects.toThrow(PGP_FAILURE_MESSAGE);
  });
});

describe.each(replies)('answering an encrypted message in %s', (_name, composer) => {
  // Breaks: the answer quotes "Encrypted message" instead of what it answers.
  it('quotes its text', async () => {
    const view = await write(composer);
    await send(view);
    expect(payload().htmlBody).toContain('<p>The <b>secret</b> plan</p>');
  });

  // Breaks: a locked key stops the user from answering at all, or the
  // placeholder is quoted, or nobody says that the quote is missing.
  it('can go without it while the key is locked, and says so', async () => {
    h.openDraft.mockResolvedValue({ ok: false, code: 'locked' });
    h.pgp.encrypt = false;
    const view = await write(composer);
    expect(view.find('[data-quoted-original="locked"]')?.textContent).toContain('or send your answer without it');
    // The cursor stays in the answer.
    expect(document.activeElement).not.toBe(view.byLabel('Key passphrase'));
    await send(view);
    expect(h.confirm).not.toHaveBeenCalled();
    expect(payload().htmlBody).not.toContain('Encrypted message');
    expect(payload().htmlBody).not.toContain('blockquote');
  });

  // Breaks: Send pressed at once quotes nothing, without a word.
  it('waits until it is known whether it opens', async () => {
    let answer = (_: unknown) => { /* set below */ };
    h.openDraft.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const view = await write(composer);
    expect(view.container.textContent).toContain('Opening the encrypted message');
    await send(view);
    expect(h.send).not.toHaveBeenCalled();
    await act(async () => answer(OPENED));
    await send(view);
    expect(payload().htmlBody).toContain('secret');
  });
});

describe('a reply begun in another app, with the encrypted message in its text', () => {
  const begun = { to: 'client@example.test', htmlContent: '<p>Fine.</p><blockquote type="cite">The secret plan</blockquote>', attachments: [] };

  // Breaks (W-4): that reply no longer gets our own quote, so nobody asks any more
  // whether the words of the encrypted message in it may go out readable.
  it('is not sent readable without asking', async () => {
    h.pgp.encrypt = false;
    const view = render(<InlineReply replyToEmail={SEALED} mode="reply" draft={begun as never} onClose={onClose} onModeChange={vi.fn()} />);
    await settle();
    await send(view);
    expect(h.confirm).toHaveBeenCalledOnce();
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe('a message brought back by Undo', () => {
  // Breaks: Undo and Send again, and the reply or forward goes out without the
  // message under it (the popup filled the quote in only for a fresh one).
  it.each(['reply', 'forward'] as const)('still has the message under it (%s)', async (mode) => {
    const view = render(popup(mode, { to: 'colleague@example.test', subject: 'x', htmlContent: '<p>Mine</p>', attachments: [], accountId: 'work' }));
    await settle();
    await send(view);
    expect(payload().htmlBody).toContain('Mine');
    expect(payload().htmlBody).toContain('secret');
  });
});

describe('a message sent encrypted a moment ago', () => {
  // Its temporary row: it holds the text as written, and main has no row by that id.
  const JUST_SENT = {
    ...SEALED, id: 'sent-1760000000000-abc123def', messageId: '<pending-1760000000000@local>', contentType: 'html',
    fromAddress: 'me@work.test', fromName: 'Me', toAddress: 'client@example.test',
    cleanBody: 'My secret answer', rawBody: '<p>My <b>secret</b> answer</p>', hasAttachments: false, attachmentNames: '',
    sentFiles: [{ filename: 'mine.pdf', content: 'JVBERg==', encoding: 'base64', size: 4, type: 'attachment' }],
  } satisfies ReplySource & ForwardSource;
  beforeEach(() => { h.openDraft.mockResolvedValue({ ok: false, code: 'failed' }); });

  // Breaks: a forward of it is stopped with "This message cannot be forwarded
  // yet" and "Try again", which never helps; or it goes without its files.
  it.each([
    ['the popup', () => <ComposeEmail mode="forward" replyToEmail={toForwardSource(JUST_SENT)} onClose={onClose} />],
    ['the box under the message', () => <InlineForward forwardEmail={toForwardSource(JUST_SENT)} onClose={onClose} />],
  ] as const)('can be forwarded in %s, whole and still encrypted', async (_name, composer) => {
    const view = await write(composer);
    expect(view.find('[data-quoted-original]')).toBeNull();
    await send(view);
    expect(payload().htmlBody).toContain('<p>My <b>secret</b> answer</p>');
    expect(payload().attachments).toEqual([expect.objectContaining({ filename: 'mine.pdf', content: 'JVBERg==' })]);
    expect(h.openDraft).not.toHaveBeenCalled();
    expect(h.confirm).not.toHaveBeenCalled();

    // It counts as encrypted all the same.
    cleanup();
    h.send.mockClear();
    h.pgp.encrypt = false;
    await send(await write(composer));
    expect(h.confirm).toHaveBeenCalledOnce();
    expect(h.send).not.toHaveBeenCalled();
  });

  // Breaks: a second message right after the first says that the first could not
  // be opened, and goes out without it.
  it.each([
    ['the popup', () => <ComposeEmail mode="reply" replyToEmail={toReplySource(JUST_SENT)} onClose={onClose} />],
    ['the box under the message', () => <InlineReply replyToEmail={toReplySource(JUST_SENT)} mode="reply" onClose={onClose} onModeChange={vi.fn()} />],
  ] as const)('is quoted by an answer to it in %s', async (_name, composer) => {
    const view = render(composer());
    await settle();
    typeInto(view.find('.ProseMirror')!, 'And one more thing');
    await settle();
    expect(view.find('[data-quoted-original]')).toBeNull();
    await send(view);
    expect(payload().htmlBody).toContain('<p>My <b>secret</b> answer</p>');
    expect(h.openDraft).not.toHaveBeenCalled();
  });
});
