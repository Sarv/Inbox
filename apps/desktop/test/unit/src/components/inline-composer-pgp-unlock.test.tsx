// @vitest-environment happy-dom
import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp-failure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: an inline reply or forward, reopened in the
// thread because main refused its send for a locked signing key, gives no way
// to unlock — or tells causes apart when an unlock fails (CASA 4.1.4) — or,
// once unlocked, Send does not go out with the encrypt/sign it was sent with.

const h = vi.hoisted(() => ({
  send: vi.fn(), pgp: vi.fn(), listOwnKeys: vi.fn(), unlock: vi.fn(), signingKeyLocked: vi.fn(), failure: vi.fn(),
  pgpState: null as Record<string, unknown> | null,
}));
vi.mock('../../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  return { useEmailStore: create(() => ({ accounts: [], activeAccountId: null, viewAccountId: null,
    selectedVirtualFolder: null, imapConfig: null, sendEmail: h.send })) };
});
vi.mock('../../../../src/hooks/useDraftAutosave', () => ({ useDraftAutosave: () => ({ composeId: 'composer-1', markDiscarded: vi.fn(), markSent: vi.fn(), closeAction: vi.fn() }) }));
vi.mock('../../../../src/hooks/useCloseComposePrompt', () => ({ useCloseComposePrompt: () => ({ requestClose: vi.fn(), isAsking: () => false, closePromptDialog: null }) }));
vi.mock('../../../../src/hooks/useForwardAttachments', () => ({ useForwardAttachments: () => ({ blocked: false, prepareAttachments: async (files: unknown) => files }) }));
vi.mock('../../../../src/hooks/usePgpCompose', () => ({
  usePgpCompose: (...args: unknown[]) => { h.pgp(...args); return { state: h.pgpState ?? { encrypt: false, request: args[3], downgrade: false }, settled: async () => true }; },
}));
vi.mock('../../../../src/utils/send-failure', () => ({ reportSendFailure: h.failure }));
vi.mock('../../../../src/services/ai-service', () => ({ getDefaultProvider: () => undefined }));
vi.mock('../../../../src/utils/attachment-reminder', () => ({ checkAttachmentBeforeSend: async () => true }));
vi.mock('../../../../src/components/RichTextEditor', () => ({ RichTextEditor: () => null }));
vi.mock('../../../../src/components/ComposeToolbar', () => ({ ComposeToolbar: ({ onSend }: { onSend: () => void }) => <button onClick={onSend}>Send</button> }));
vi.mock('../../../../src/components/SmtpNotConfiguredBanner', () => ({ SmtpNotConfiguredBanner: () => null }));
vi.mock('../../../../src/components/FromAccountBar', () => ({ FromAccountBar: () => null }));
vi.mock('../../../../src/components/ForwardAttachmentStatus', () => ({ ForwardAttachmentStatus: () => null }));
vi.mock('../../../../src/components/PolishModal', () => ({ PolishModal: () => null }));
vi.mock('../../../../src/components/SandboxedEmailBody', () => ({ SandboxedEmailBody: () => null }));
vi.mock('../../../../src/components/SelectionPolishMenu', () => ({ SELECTION_MENU_WIDTH: 200, SelectionPolishMenu: () => null }));
vi.mock('../../../../src/components/EmailInput', () => ({ EmailInput: () => null }));

import { PGP_LOCKED_TITLE, PGP_UNLOCK_TO_SIGN } from '../../../../src/components/email-detail/pgp-view-model';
import { InlineForward } from '../../../../src/components/InlineForward';
import { InlineReply } from '../../../../src/components/InlineReply';
import { useEmailStore } from '../../../../src/store/email-store';
import type { StoredAccount } from '../../../../src/store/types';
import type { ForwardSource } from '../../../../src/utils/forward-quote';
import type { ReplySource } from '../../../../src/utils/reply-source';
import { act, cleanup, fire, render, settle, typeInto } from '../../../helpers/render';

const home = { id: 'home', email: 'me@home.test', identities: ['me@home.test'] } as StoredAccount;
const incoming: ReplySource & ForwardSource = { id: 'incoming', accountId: 'home', messageId: '<incoming@test>', threadId: 'thread',
  subject: 'Plan', fromAddress: 'client@example.test', fromName: 'Client', toAddress: 'me@home.test', ccAddress: null,
  date: 100, cleanBody: 'The plan.', rawBody: '<p>The plan.</p>' } as ReplySource & ForwardSource;
const RESTORED = { to: 'client@example.test', cc: '', htmlContent: '<p>Agreed.</p>', attachments: [], pgpUnlock: { encrypt: true, sign: true } };

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  h.pgpState = null;
  h.send.mockResolvedValue(undefined);
  h.listOwnKeys.mockResolvedValue({ success: true, data: [{ fingerprint: 'A', unlocked: false }] });
  h.signingKeyLocked.mockResolvedValue({ success: true, data: false });
  (window as unknown as { electronAPI: unknown }).electronAPI = { pgp: { listOwnKeys: h.listOwnKeys, unlock: h.unlock, signingKeyLocked: h.signingKeyLocked } };
  useEmailStore.setState({ accounts: [home], activeAccountId: 'home', viewAccountId: null, imapConfig: { username: home.email }, selectedVirtualFolder: null, threadEmails: [] });
});
afterEach(cleanup);

const composers = [
  ['InlineReply', (draft?: object) => <InlineReply replyToEmail={incoming} mode="reply" onClose={vi.fn()} onModeChange={vi.fn()} draft={draft as never} />],
  ['InlineForward', (draft?: object) => <InlineForward forwardEmail={incoming} onClose={vi.fn()} draft={draft} />],
] as const;

describe.each(composers)('%s reopened for a locked signing key', (_name, composer) => {
  const prompt = (view: ReturnType<typeof render>) => view.find('[data-pgp-send-unlock]');
  const submitPassphrase = async (view: ReturnType<typeof render>, passphrase: string) => {
    typeInto(view.byLabel('Key passphrase'), passphrase);
    await act(async () => prompt(view)!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await settle();
  };

  // Breaks: no unlock prompt, a cause-specific failure text, no retry, or a send without the restored toggles.
  it('shows the unlock prompt, keeps it for a retry, and sends with the restored toggles once unlocked', async () => {
    h.unlock.mockResolvedValueOnce({ success: false, error: PGP_FAILURE_MESSAGE }).mockResolvedValueOnce({ success: true });
    h.signingKeyLocked.mockResolvedValueOnce({ success: true, data: true }).mockResolvedValueOnce({ success: true, data: false });
    const view = render(composer(RESTORED));
    expect(prompt(view)?.textContent).toContain(PGP_LOCKED_TITLE);
    expect(prompt(view)?.textContent).toContain(PGP_UNLOCK_TO_SIGN);
    expect(h.pgp.mock.lastCall?.[3]).toEqual({ encrypt: true, sign: true });

    await submitPassphrase(view, 'wrong');
    expect(prompt(view)?.textContent).toContain(PGP_FAILURE_MESSAGE);
    await submitPassphrase(view, 'right');
    // Re-checked for the account address this composer sends as.
    expect(h.signingKeyLocked).toHaveBeenLastCalledWith('me@home.test');
    expect(prompt(view)).toBeNull();

    fire(view.all('button').find((button) => button.textContent === 'Send') ?? null, 'click');
    await settle();
    expect(h.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pgp: { encrypt: true, sign: true } }));
  });

  // Breaks: encryption asked for but not deliverable goes out in plaintext.
  it('refuses to send while encryption was asked for but cannot be carried', async () => {
    h.pgpState = { encrypt: false, request: undefined, downgrade: true };
    const view = render(composer(RESTORED));
    fire(view.all('button').find((button) => button.textContent === 'Send') ?? null, 'click');
    await settle();
    expect(h.send).not.toHaveBeenCalled();
    // With the composer it was written in, so that the notice goes when it is sent again (LT-105).
    expect(h.failure).toHaveBeenCalledWith(expect.objectContaining({ message: PGP_FAILURE_MESSAGE }), 'composer-1');
  });

  // Breaks: the prompt shows on a composer nobody refused.
  it('shows no prompt for an ordinary draft', () => {
    const view = render(composer({ to: 'client@example.test', cc: '', htmlContent: '<p>Hi</p>', attachments: [] }));
    expect(prompt(view)).toBeNull();
    expect(h.pgp.mock.lastCall?.[3]).toBeUndefined();
  });
});

describe.each(composers)('%s in an encrypted conversation', (_name, composer) => {
  // Breaks (EXT-P1): the second answer, given to one's own message, starts with
  // encryption off and goes out readable; or it loses it when the reader moves on.
  it('starts encrypted when any message of it is, and stays so', async () => {
    const view = render(composer());
    expect(h.pgp.mock.lastCall?.[2]).toBe(false);
    cleanup();

    useEmailStore.setState({ threadEmails: [{ id: 'first', threadId: 'thread', pgpStatus: 'encrypted' }, incoming] as never });
    const second = render(composer());
    expect(h.pgp.mock.lastCall?.[2]).toBe(true);
    act(() => useEmailStore.setState({ threadEmails: [{ id: 'other', threadId: 'elsewhere' }] as never }));
    await settle();
    expect(h.pgp.mock.lastCall?.[2]).toBe(true);
    expect(view).not.toBe(second);
  });
});
