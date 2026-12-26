// @vitest-environment happy-dom
import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp-failure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ComposeEmail } from '../../../../src/components/ComposeEmail';
import { PGP_LOCKED_TITLE, PGP_UNLOCK_TO_SIGN } from '../../../../src/components/email-detail/pgp-view-model';
import { act, cleanup, fire, render, settle, typeInto } from '../../../helpers/render';

// What breaks if this file fails: the popup composer, reopened because main
// refused its send for a locked signing key, gives no way to unlock — or its
// prompt says why an unlock failed in words that vary (CASA 4.1.4) — or, once
// unlocked, Send does not go out with the toggles the refused send had.

const h = vi.hoisted(() => ({
  send: vi.fn(), pgp: vi.fn(), failure: vi.fn(), listOwnKeys: vi.fn(), unlock: vi.fn(), signingKeyLocked: vi.fn(),
  pgpState: null as Record<string, unknown> | null, thread: [] as object[],
}));
vi.mock('../../../../src/store/email-store', () => ({
  useEmailStore: (selector?: (state: unknown) => unknown) => {
    const state = {
      accounts: [{ id: 'work', email: 'work@example.com', identities: ['work@example.com', 'alias@example.com'] }],
      activeAccountId: 'work',
      imapConfig: { username: 'work@example.com' },
      threadEmails: h.thread,
    };
    return selector ? selector(state) : state;
  },
}));
vi.mock('../../../../src/components/useCompose', () => ({
  useCompose: ({ initialDraft }: { initialDraft?: { to?: string; subject?: string; htmlContent?: string } }) => ({
    to: initialDraft?.to ?? 'buyer@example.com', cc: '', bcc: '', pendingTo: [], pendingCc: [], pendingBcc: [],
    subject: initialDraft?.subject ?? 'Proposal', htmlBody: initialDraft?.htmlContent ?? '<p>Please review.</p>', plainBody: 'Please review.',
    attachments: [], sending: false, showCc: false, showBcc: false, showPolishModal: false,
    recipients: { to: initialDraft?.to ? [initialDraft.to] : ['buyer@example.com'], cc: [], bcc: [] }, sendProblem: null, showSendProblem: false, readyToSend: () => true,
    getSignature: () => '', sendEmail: h.send,
    setTo: vi.fn(), setCc: vi.fn(), setBcc: vi.fn(), setPendingTo: vi.fn(), setPendingCc: vi.fn(), setPendingBcc: vi.fn(),
    setSubject: vi.fn(), setHtmlBody: vi.fn(), setBody: vi.fn(), setAttachments: vi.fn(), setSending: vi.fn(),
    setShowCc: vi.fn(), setShowBcc: vi.fn(), setShowPolishModal: vi.fn(), setPolishMode: vi.fn(),
  }),
}));
vi.mock('../../../../src/hooks/useDraftAutosave', () => ({ useDraftAutosave: () => ({ composeId: 'composer-1', markDiscarded: () => 'draft-message-id', markSent: () => 'draft-message-id', closeAction: vi.fn() }) }));
vi.mock('../../../../src/hooks/useForwardAttachments', () => ({ useForwardAttachments: () => ({ blocked: false }) }));
vi.mock('../../../../src/hooks/useCloseComposePrompt', () => ({ useCloseComposePrompt: () => ({ requestClose: vi.fn(), isAsking: () => false, closePromptDialog: null }) }));
// The hook's answer for what the composer asks: the restored request as the
// user's own choice (what the real hook does), unless a test says otherwise.
vi.mock('../../../../src/hooks/usePgpCompose', () => ({
  usePgpCompose: (...args: unknown[]) => { h.pgp(...args); return { state: h.pgpState ?? { encrypt: true, request: args[3] ?? undefined, downgrade: false }, settled: async () => true }; },
}));
vi.mock('../../../../src/services/ai-service', () => ({ getDefaultProvider: () => null }));
vi.mock('../../../../src/utils/attachment-reminder', () => ({ checkAttachmentBeforeSend: async () => true }));
vi.mock('../../../../src/utils/send-failure', () => ({ reportSendFailure: h.failure }));
vi.mock('../../../../src/components/ComposeToolbar', () => ({ ComposeToolbar: ({ onSend }: { onSend: () => void }) => <button onClick={onSend}>Send</button> }));
vi.mock('../../../../src/components/EmailInput', () => ({ EmailInput: () => <div /> }));
vi.mock('../../../../src/components/RichTextEditor', () => ({ RichTextEditor: () => <div />, EMPTY_EDITOR_HTML: '<p></p>' }));
vi.mock('../../../../src/components/ForwardAttachmentStatus', () => ({ ForwardAttachmentStatus: () => null }));
vi.mock('../../../../src/components/SmtpNotConfiguredBanner', () => ({ SmtpNotConfiguredBanner: () => null }));
vi.mock('../../../../src/components/QuotedOriginalPreview', () => ({ QuotedOriginalPreview: () => null }));
vi.mock('../../../../src/components/SandboxedEmailBody', () => ({ SandboxedEmailBody: () => null }));
vi.mock('../../../../src/components/PolishModal', () => ({ PolishModal: () => null }));
vi.mock('../../../../src/components/SelectionPolishMenu', () => ({ SelectionPolishMenu: () => null }));

const RESTORED = { to: 'buyer@example.com', subject: 'Proposal', htmlContent: '<p>Please review.</p>', pgpUnlock: { encrypt: true, sign: true } };

beforeEach(() => {
  vi.clearAllMocks();
  h.pgpState = null;
  h.thread = [];
  h.send.mockResolvedValue(undefined);
  h.listOwnKeys.mockResolvedValue({ success: true, data: [{ fingerprint: 'A', unlocked: false }] });
  h.signingKeyLocked.mockResolvedValue({ success: true, data: false });
  (window as unknown as { electronAPI: unknown }).electronAPI = { pgp: { listOwnKeys: h.listOwnKeys, unlock: h.unlock, signingKeyLocked: h.signingKeyLocked } };
});
afterEach(cleanup);

const prompt = (view: ReturnType<typeof render>) => view.find('[data-pgp-send-unlock]');
const submitPassphrase = async (view: ReturnType<typeof render>, passphrase: string) => {
  typeInto(view.byLabel('Key passphrase'), passphrase);
  await act(async () => prompt(view)!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  await settle();
};

describe('ComposeEmail reopened for a locked signing key', () => {
  // Breaks: the reopened composer has no unlock prompt, a failed unlock says
  // "wrong passphrase" (or nothing), the prompt is gone before a retry, or Send
  // after unlocking drops the encrypt/sign the refused send asked for.
  it('shows the unlock prompt, keeps it for a retry, and sends with the restored toggles once unlocked', async () => {
    h.unlock.mockResolvedValueOnce({ success: false, error: PGP_FAILURE_MESSAGE }).mockResolvedValueOnce({ success: true });
    // Still locked after the wrong passphrase, open after the right one.
    h.signingKeyLocked.mockResolvedValueOnce({ success: true, data: true }).mockResolvedValueOnce({ success: true, data: false });
    const view = render(<ComposeEmail mode="new" draft={RESTORED} onClose={vi.fn()} />);
    expect(prompt(view)?.textContent).toContain(PGP_LOCKED_TITLE);
    expect(prompt(view)?.textContent).toContain(PGP_UNLOCK_TO_SIGN);
    expect(h.pgp).toHaveBeenLastCalledWith('work@example.com', ['buyer@example.com'], false, { encrypt: true, sign: true });

    await submitPassphrase(view, 'wrong');
    expect(prompt(view)?.textContent).toContain(PGP_FAILURE_MESSAGE);
    expect(prompt(view)?.textContent).not.toMatch(/wrong|did not unlock/i);

    await submitPassphrase(view, 'right');
    expect(h.unlock).toHaveBeenLastCalledWith('A', 'right');
    // Re-checked for the address this composer sends as.
    expect(h.signingKeyLocked).toHaveBeenLastCalledWith('work@example.com');
    expect(prompt(view)).toBeNull();

    fire(view.all('button').find((button) => button.textContent === 'Send') ?? null, 'click');
    await settle();
    expect(h.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pgp: { encrypt: true, sign: true } }));
    expect(h.failure).not.toHaveBeenCalled();
  });

  // THE plaintext leak (A1): a send from an alias — the address with the key —
  // refused for a locked key reopened on the PRIMARY address, which has no
  // key, so the retried message went out unencrypted (or signed as someone
  // else). The reopened composer keeps the alias, re-checks its key, and sends
  // from it, encrypted. The same draft carries the alias through Undo send.
  it('reopens on the alias it sent as, unlocks that key, and sends from it, encrypted', async () => {
    h.unlock.mockResolvedValue({ success: true });
    const view = render(<ComposeEmail mode="new" draft={{ ...RESTORED, from: 'alias@example.com' }} onClose={vi.fn()} />);
    expect(h.pgp).toHaveBeenLastCalledWith('alias@example.com', ['buyer@example.com'], false, { encrypt: true, sign: true });
    await submitPassphrase(view, 'alias-pass');
    expect(h.signingKeyLocked).toHaveBeenLastCalledWith('alias@example.com');
    expect(prompt(view)).toBeNull();

    fire(view.all('button').find((button) => button.textContent === 'Send') ?? null, 'click');
    await settle();
    expect(h.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      from: 'alias@example.com',
      pgp: { encrypt: true, sign: true },
      draft: expect.objectContaining({ from: 'alias@example.com' }),
    }));
  });

  // Breaks: a passphrase that opened some OTHER key closes the prompt, Send is
  // refused again for the same locked key, and the prompt comes back — a loop.
  it('keeps the prompt while the key this composer needs is still locked', async () => {
    h.unlock.mockResolvedValue({ success: true });
    h.signingKeyLocked.mockResolvedValue({ success: true, data: true });
    const view = render(<ComposeEmail mode="new" draft={RESTORED} onClose={vi.fn()} />);
    await submitPassphrase(view, 'other-key-pass');
    expect(prompt(view)?.textContent).toContain(PGP_FAILURE_MESSAGE);
    expect(view.byLabel('Key passphrase')).not.toBeNull();
  });

  // Breaks: the key was unlocked elsewhere meanwhile — nothing is locked, and the prompt is a dead end.
  it('closes the prompt when nothing is locked any more', async () => {
    h.listOwnKeys.mockResolvedValue({ success: true, data: [{ fingerprint: 'A', unlocked: true }] });
    const view = render(<ComposeEmail mode="new" draft={RESTORED} onClose={vi.fn()} />);
    await submitPassphrase(view, 'anything');
    expect(h.unlock).not.toHaveBeenCalled();
    expect(prompt(view)).toBeNull();
  });

  // The backstop for A1: whatever else goes wrong, encryption asked for but
  // not deliverable (an address with no key, defaults not loaded) must never
  // become a plaintext send. The composer stays open, with the one sentence.
  it('refuses to send while encryption was asked for but cannot be carried', async () => {
    h.pgpState = { encrypt: false, request: undefined, downgrade: true };
    const onClose = vi.fn();
    const view = render(<ComposeEmail mode="new" draft={RESTORED} onClose={onClose} />);
    fire(view.all('button').find((button) => button.textContent === 'Send') ?? null, 'click');
    await settle();
    expect(h.send).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // With the composer it was written in, so that the notice goes when it is sent again (LT-105).
    expect(h.failure).toHaveBeenCalledWith(expect.objectContaining({ message: PGP_FAILURE_MESSAGE }), 'composer-1');
  });

  // Breaks: the prompt appears on a composer nobody refused, or survives a switch to full screen after unlocking.
  it('shows no prompt for an ordinary draft', () => {
    const view = render(<ComposeEmail mode="new" draft={{ to: 'buyer@example.com' }} onClose={vi.fn()} />);
    expect(prompt(view)).toBeNull();
  });

  // Breaks: the prompt is lost when the composer goes full screen before the user unlocks.
  it('keeps the prompt in full screen', async () => {
    const view = render(<ComposeEmail mode="new" draft={RESTORED} onClose={vi.fn()} />);
    fire(view.all('button').find((button) => button.getAttribute('aria-label') === 'Full screen') ?? null, 'click');
    await settle();
    expect(prompt(view)?.textContent).toContain(PGP_UNLOCK_TO_SIGN);
  });
});

describe('ComposeEmail in an encrypted conversation', () => {
  const answered = { id: 'answered', threadId: 'thread', accountId: 'work', subject: 'Plan', fromAddress: 'buyer@example.com', fromName: 'Buyer',
    toAddress: 'work@example.com', ccAddress: null, date: 100, cleanBody: 'The plan.', rawBody: '<p>The plan.</p>' };
  const startsEncrypted = () => h.pgp.mock.lastCall?.[2];

  // Breaks (EXT-P1): an answer or a forward in the popup, of a message without
  // the mark in a conversation that has been encrypted, starts with encryption
  // off and goes out readable; or it loses it when the reader moves on.
  it.each(['reply', 'replyAll', 'forward'] as const)('starts encrypted when any message of it is, and stays so (%s)', async (mode) => {
    const popup = () => <ComposeEmail mode={mode} replyToEmail={answered} onClose={vi.fn()} />;
    h.thread = [answered];
    render(popup());
    expect(startsEncrypted()).toBe(false);
    cleanup();

    h.thread = [{ id: 'first', threadId: 'thread', pgpStatus: 'encrypted' }, answered];
    const view = render(popup());
    expect(startsEncrypted()).toBe(true);
    h.thread = [{ id: 'other', threadId: 'elsewhere' }];
    h.pgp.mockClear();
    view.rerender(popup());
    expect(startsEncrypted()).toBe(true);
  });

  // Breaks: a new message, written while such a conversation is open, cannot go to somebody without a key.
  it('leaves a new message alone', () => {
    h.thread = [{ id: 'first', threadId: 'thread', pgpStatus: 'encrypted' }];
    render(<ComposeEmail mode="new" onClose={vi.fn()} />);
    expect(startsEncrypted()).toBe(false);
  });
});
