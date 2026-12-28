// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ForwardSource } from '../../../../src/utils/forward-quote';
import type { ReplySource } from '../../../../src/utils/reply-source';
import { act, cleanup, fire, render, settle, typeInto } from '../../../helpers/render';

// The three real composers with their real OpenPGP state, keyboard and toolbar.
// What breaks if this file fails: a message goes out in the clear because Send
// was pressed before the recipient's key was found (gaps-2).
const h = vi.hoisted(() => ({ send: vi.fn(), composeDefaults: vi.fn(), resolveRecipients: vi.fn() }));
vi.mock('../../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  return { useEmailStore: create(() => ({
    accounts: [{ id: 'work', email: 'me@work.test' }], activeAccountId: 'work', viewAccountId: null, selectedVirtualFolder: null,
    imapConfig: { username: 'me@work.test' }, sendEmail: h.send, discardDraft: vi.fn(),
  })) };
});
vi.mock('../../../../src/services/ai-service', () => ({ getDefaultProvider: () => null }));
vi.mock('../../../../src/hooks/useDraftAutosave', () => ({
  useDraftAutosave: () => ({ markDiscarded: () => undefined, markSent: () => undefined, closeAction: () => 'keep' }),
}));
vi.mock('../../../../src/hooks/useForwardAttachments', () => ({ useForwardAttachments: () => ({ blocked: false }) }));
vi.mock('../../../../src/utils/attachment-reminder', () => ({ checkAttachmentBeforeSend: vi.fn(async () => true) }));
vi.mock('../../../../src/components/EmailInput', () => ({
  EmailInput: ({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder: string }) =>
    <input data-field={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />,
}));
vi.mock('../../../../src/components/RichTextEditor', () => ({
  EMPTY_EDITOR_HTML: '<p></p>',
  RichTextEditor: ({ content, onChange }: { content: string; onChange: (html: string, text: string) => void }) =>
    <textarea className="ProseMirror" value={content} onChange={(event) => onChange(`<p>${event.target.value}</p>`, event.target.value)} />,
}));
vi.mock('../../../../src/components/QuotedOriginalPreview', () => ({ QuotedOriginalPreview: () => null, QuotedOriginalToggle: () => null }));
vi.mock('../../../../src/components/ForwardAttachmentStatus', () => ({ ForwardAttachmentStatus: () => null }));
vi.mock('../../../../src/components/SandboxedEmailBody', () => ({ SandboxedEmailBody: () => null }));
vi.mock('../../../../src/components/SmtpNotConfiguredBanner', () => ({ SmtpNotConfiguredBanner: () => null }));

const { ComposeEmail } = await import('../../../../src/components/ComposeEmail');
const { InlineReply } = await import('../../../../src/components/InlineReply');
const { InlineForward } = await import('../../../../src/components/InlineForward');
const { PGP_KEYS_NOT_CONFIRMED } = await import('../../../../src/components/PgpSendWait');

const RECEIVED: ReplySource & ForwardSource = {
  id: 'row-1', messageId: '<received@test>', threadId: 'thread-1', accountId: 'work', subject: 'Quote', fromAddress: 'client@example.test',
  fromName: 'Client', toAddress: 'me@work.test', ccAddress: null, date: 1_760_000_000, cleanBody: 'Please quote.', rawBody: '<p>Please quote.</p>',
};
const onClose = vi.fn();
const composers = [
  ['the popup', () => <ComposeEmail mode="new" onClose={onClose} />],
  ['the inline reply', () => <InlineReply replyToEmail={RECEIVED} mode="reply" onClose={onClose} onModeChange={vi.fn()} />],
  ['the inline forward', () => <InlineForward forwardEmail={RECEIVED} onClose={onClose} />],
] as const;

type View = ReturnType<typeof render>;
const button = (view: View, text: string) => view.all('button').find((one) => one.textContent?.trim() === text) as HTMLButtonElement | undefined;
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const text = (view: View) => view.find('.ProseMirror')!;
// The first line: a reply and a forward quote their original under it.
const sent = () => h.send.mock.calls.map(([payload]) => [payload.body.split('\n')[0], payload.pgp]);
/** Folded to its bar, the message is still there, only out of sight. */
const outOfSight = (view: View) => text(view).closest('.hidden') !== null;

/** The composer with its recipient typed, its text written, and Send pressed at once. */
async function sendAtOnce(composer: () => React.JSX.Element): Promise<View> {
  const view = render(composer());
  await settle();
  const to = view.find('[data-field="Recipients"]');
  if (to) typeInto(to, 'client@example.test');
  typeInto(text(view), 'Hello');
  await settle();
  fire(text(view), 'keydown', { key: 'Enter', metaKey: true });
  await settle();
  return view;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.clear();
  h.send.mockResolvedValue(undefined);
  h.composeDefaults.mockResolvedValue({ success: true, data: { hasOwnKey: true, signByDefault: false, autoEncrypt: true } });
  h.resolveRecipients.mockImplementation(() => new Promise(() => { /* no answer */ }));
  Object.defineProperty(window, 'electronAPI', {
    configurable: true, value: { pgp: { composeDefaults: h.composeDefaults, resolveRecipients: h.resolveRecipients }, agent: {}, drafts: {}, emails: {} },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Reflect.deleteProperty(window, 'electronAPI');
});

describe.each(composers)('Send in %s before the key was found', (_name, composer) => {
  // Breaks: the mail goes out in the clear, or Send seems to do nothing.
  it('waits, says so, and goes out encrypted once it is', async () => {
    let found = (_: unknown) => { /* set below */ };
    h.resolveRecipients.mockReturnValue(new Promise((resolve) => { found = resolve; }));
    const view = await sendAtOnce(composer);
    await pass(2_000);
    expect(h.send).not.toHaveBeenCalled();
    expect(view.find('[role="status"]')?.textContent).toContain('Checking encryption keys');
    expect(button(view, 'Send')?.disabled).toBe(true);

    // What was typed meanwhile is part of the message.
    typeInto(text(view), 'Hello again');
    await act(async () => found({ success: true, data: [{ email: 'client@example.test', status: 'key', source: 'wkd', fingerprint: 'F' }] }));
    await settle();
    expect(sent()).toEqual([['Hello again', { encrypt: true, sign: false }]]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // Breaks: with no answer at all the message is sent unencrypted without a question.
  it('asks after ten seconds, keeps the message, and sends plain only when told to', async () => {
    const view = await sendAtOnce(composer);
    await pass(10_000);
    expect(view.container.textContent).toContain(PGP_KEYS_NOT_CONFIRMED);
    expect(document.activeElement).toBe(button(view, 'Keep waiting'));
    expect(h.send).not.toHaveBeenCalled();

    fire(button(view, 'Keep waiting')!, 'click');
    await settle();
    expect(view.container.textContent).toContain('Checking encryption keys');
    expect(document.activeElement).toBe(text(view));
    await pass(10_000);
    fire(button(view, 'Send without encryption')!, 'click');
    await settle();
    expect(sent()).toEqual([['Hello', { encrypt: false, sign: false }]]);
  });

  // Breaks (gaps-2): offline, or with the key server down, the message goes out
  // in the clear, at once or while the question is on screen.
  it.each([
    ['nobody can say', () => ({ success: true, data: [{ email: 'client@example.test', status: 'unknown' }] })],
    ['the lookup is refused', () => ({ success: false, error: 'x' })],
  ])('asks, and does not send by itself, when %s', async (_why, answer) => {
    h.resolveRecipients.mockImplementation(async () => answer());
    const view = await sendAtOnce(composer);
    await pass(400);
    await pass(0);
    expect(view.container.textContent).toContain(PGP_KEYS_NOT_CONFIRMED);
    await pass(120_000);
    expect(h.send).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    fire(button(view, 'Send without encryption')!, 'click');
    await settle();
    expect(sent()).toEqual([['Hello', { encrypt: false, sign: false }]]);
  });

  // Breaks: a minimized message looks sent while it waits, and the question
  // about it is asked where nobody can see it.
  it('says so in the bar when minimized, and opens again to ask', async () => {
    const view = await sendAtOnce(composer);
    fire(view.find('[aria-label="Minimize"]'), 'click');
    await settle();
    expect(outOfSight(view)).toBe(true);
    expect(view.container.textContent).toContain('Checking encryption keys');
    await pass(10_000);
    expect(view.container.textContent).toContain(PGP_KEYS_NOT_CONFIRMED);
    expect(outOfSight(view)).toBe(false);

    // Minimized once more it stays so, but still does not look sent.
    fire(view.find('[aria-label="Minimize"]'), 'click');
    await pass(60_000);
    expect(outOfSight(view)).toBe(true);
    expect(view.container.textContent).toContain('Not sent yet');
    expect(h.send).not.toHaveBeenCalled();
  });

  // Breaks: a message closed while it waited is sent all the same.
  it('sends nothing once the composer is closed', async () => {
    const view = await sendAtOnce(composer);
    view.unmount();
    await pass(20_000);
    expect(h.send).not.toHaveBeenCalled();
  });

  // Breaks: everyone without automatic encryption waits.
  it('does not wait when nothing would be encrypted', async () => {
    h.composeDefaults.mockResolvedValue({ success: true, data: { hasOwnKey: true, signByDefault: false, autoEncrypt: false } });
    await sendAtOnce(composer);
    expect(sent()).toEqual([['Hello', { encrypt: false, sign: false }]]);
  });
});

describe.each(composers)('an encrypted message in %s to somebody without a key', (_name, composer) => {
  const lock = (view: View) => view.find('[data-pgp-toggle="encrypt"]');
  const missing = async () => {
    h.composeDefaults.mockResolvedValue({ success: true, data: { hasOwnKey: true, signByDefault: false, autoEncrypt: false } });
    h.resolveRecipients.mockResolvedValue({ success: true, data: [{ email: 'client@example.test', status: 'none' }] });
    const view = render(composer());
    await settle();
    const to = view.find('[data-field="Recipients"]');
    if (to) typeInto(to, 'client@example.test');
    typeInto(text(view), 'Hello');
    await pass(1_000);
    fire(lock(view), 'click');
    await settle();
    fire(text(view), 'keydown', { key: 'Enter', metaKey: true });
    await settle();
    return view;
  };

  // Breaks (EXT-P3, EXT-P8): Send is grey for ever, or waits for a key nobody
  // has, and nothing says for whom, or what can be done.
  it('names them, and goes back to the message or sends it plain', async () => {
    const view = await missing();
    expect(h.send).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain('No encryption key could be confirmed for client@example.test.');
    fire(button(view, 'Back to the message')!, 'click');
    await settle();
    expect(button(view, 'Back to the message')).toBeUndefined();
    await pass(30_000);
    expect(h.send).not.toHaveBeenCalled();
    expect((text(view) as HTMLTextAreaElement).value).toContain('Hello');

    fire(text(view), 'keydown', { key: 'Enter', metaKey: true });
    await settle();
    fire(button(view, 'Send without encryption')!, 'click');
    await settle();
    expect(sent()).toHaveLength(1);
    expect(sent()[0][1]?.encrypt ?? false).toBe(false);
  });
});
