// @vitest-environment happy-dom
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ autosave: vi.fn(), send: vi.fn() }));
vi.mock('../../../../src/store/email-store', async () => {
  const { create } = await import('zustand');
  return { useEmailStore: create(() => ({ accounts: [], activeAccountId: null, viewAccountId: null,
    selectedVirtualFolder: null, imapConfig: null, sendEmail: h.send })) };
});
vi.mock('../../../../src/hooks/useDraftAutosave', () => ({ useDraftAutosave: (value: unknown) => {
  h.autosave(value);
  return { markDiscarded: vi.fn(), markSent: vi.fn(), closeAction: vi.fn() };
} }));
vi.mock('../../../../src/hooks/useCloseComposePrompt', () => ({ useCloseComposePrompt: () => ({ requestClose: vi.fn(), isAsking: () => false, closePromptDialog: null }) }));
vi.mock('../../../../src/hooks/usePgpCompose', () => ({ usePgpCompose: () => ({ state: { encrypt: false }, settled: async () => true }) }));
vi.mock('../../../../src/services/ai-service', () => ({ getDefaultProvider: () => undefined }));
vi.mock('../../../../src/components/RichTextEditor', () => ({ RichTextEditor: () => null }));
vi.mock('../../../../src/components/ComposeToolbar', () => ({ ComposeToolbar: () => null }));
vi.mock('../../../../src/components/SmtpNotConfiguredBanner', () => ({ SmtpNotConfiguredBanner: () => null }));
vi.mock('../../../../src/components/PolishModal', () => ({ PolishModal: () => null }));
vi.mock('../../../../src/components/SandboxedEmailBody', () => ({ SandboxedEmailBody: () => null }));
vi.mock('../../../../src/components/SelectionPolishMenu', () => ({ SELECTION_MENU_WIDTH: 200, SelectionPolishMenu: () => null }));
vi.mock('../../../../src/components/EmailInput', () => ({ EmailInput: ({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder: string }) =>
  <input value={value} placeholder={placeholder} onInput={event => onChange(event.currentTarget.value)} /> }));

import { InlineReply } from '../../../../src/components/InlineReply';
import { useEmailStore } from '../../../../src/store/email-store';
import type { StoredAccount } from '../../../../src/store/types';
import type { ReplySource } from '../../../../src/utils/reply-source';
import { act, cleanup, fire, render, settle, typeInto } from '../../../helpers/render';

const home = { id: 'home', email: 'active@home.test', identities: ['active@home.test', 'alias@home.test'] } as StoredAccount;
const work = { id: 'work', email: 'owner@work.test', identities: ['owner@work.test', 'sales@work.test'] } as StoredAccount;
const incoming: ReplySource = { id: 'incoming', accountId: 'work', messageId: '<incoming@test>', threadId: 'thread',
  subject: 'Requested quote', fromAddress: 'client@example.test', fromName: 'Client',
  toAddress: 'owner@work.test, sales@work.test, active@home.test', ccAddress: 'teammate@example.test, CLIENT@example.test',
  date: 100, cleanBody: 'Please send the quote.', rawBody: '<p>Please send the quote.</p>' };
const props = { replyToEmail: incoming, mode: 'replyAll' as const, onClose: vi.fn(), onModeChange: vi.fn() };
const recipients = () => h.autosave.mock.lastCall?.[0] as { to: string; cc: string; subject: string };

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useEmailStore.setState({ accounts: [home, work], activeAccountId: 'home', viewAccountId: null,
    imapConfig: { username: home.email }, selectedVirtualFolder: null });
});
afterEach(cleanup);

describe('InlineReply recipient ownership', () => {
  it('uses the secondary source account and its identities while retaining another account as a recipient', () => {
    render(<InlineReply {...props} />);
    expect(recipients()).toMatchObject({ to: 'Client <client@example.test>', cc: 'active@home.test, teammate@example.test', subject: 'Re: Requested quote' });
    expect(h.send).not.toHaveBeenCalled();
  });

  // Breaks: the box on screen answers the sender although the mail asks for replies elsewhere.
  it('answers the Reply-To of the message', () => {
    render(<InlineReply {...props} mode="reply" replyToEmail={{ ...incoming, replyTo: 'quotes@example.test, desk@example.test' }} />);
    expect(recipients()).toMatchObject({ to: 'quotes@example.test, desk@example.test', cc: '' });
  });

  // Breaks (W3): a reply to a message sent a moment ago names the stand-in the
  // row had before the Outbox named it, and the recipient's app starts a new conversation.
  it('names a message that got its Message-ID while the box was open', () => {
    const justSent = { ...incoming, id: 'sent-1766500000000-ab12', messageId: '<pending-1766500000000@local>' };
    render(<InlineReply {...props} replyToEmail={justSent} />);
    const named = () => (h.autosave.mock.lastCall?.[0] as { inReplyTo?: string }).inReplyTo;
    expect(named()).toBe('sent-1766500000000-ab12');
    act(() => useEmailStore.setState({ threadEmails: [{ ...justSent, messageId: '<real@work.test>' }] } as never));
    expect(named()).toBe('<real@work.test>');
    useEmailStore.setState({ threadEmails: undefined } as never);
  });

  it('recalculates for an explicit mode change, including replies to an own send-as alias', () => {
    const sent = { ...incoming, fromAddress: 'SALES@work.test', toAddress: 'owner@work.test, client@example.test', ccAddress: 'sales@work.test, other@example.test' };
    const view = render(<InlineReply {...props} replyToEmail={sent} mode="reply" />);
    expect(recipients()).toMatchObject({ to: 'client@example.test', cc: '' });
    view.rerender(<InlineReply {...props} replyToEmail={sent} mode="replyAll" />);
    expect(recipients()).toMatchObject({ to: 'client@example.test', cc: 'other@example.test' });
  });

  it('preserves edited To/Cc when IMAP settings and account metadata refresh', () => {
    const view = render(<InlineReply {...props} />);
    fire(view.all('button').find(button => button.textContent?.startsWith('Cc:'))!, 'click');
    typeInto(view.find('input[placeholder="Recipients"]'), 'chosen@example.test');
    typeInto(view.find('input[placeholder="Cc recipients"]'), 'reviewer@example.test');
    act(() => { useEmailStore.setState({ imapConfig: { username: 'changed-login@provider.test' },
      accounts: [home, { ...work, identities: [...work.identities!, 'new-alias@work.test'] }] }); });
    view.rerender(<InlineReply {...props} replyToEmail={{ ...incoming, rawBody: '<p>Downloaded original</p>' }} />);
    expect(recipients()).toMatchObject({ to: 'chosen@example.test', cc: 'reviewer@example.test', subject: 'Re: Requested quote' });
  });

  it('preserves restored recipients and subject through Strict Mode and account updates', () => {
    const draft = { to: 'saved@example.test', cc: 'saved-cc@example.test', subject: 'Saved subject', htmlContent: '<p>Saved draft.</p>', attachments: [] };
    render(<StrictMode><InlineReply {...props} draft={draft} /></StrictMode>);
    act(() => { useEmailStore.setState({ imapConfig: { username: 'another-login@test' }, accounts: [home, { ...work }] }); });
    expect(recipients()).toMatchObject({ to: draft.to, cc: draft.cc, subject: draft.subject });
    expect(h.send).not.toHaveBeenCalled();
  });

  it('updates recipients for a different message from the same sender', () => {
    const view = render(<InlineReply {...props} />);
    view.rerender(<InlineReply {...props} replyToEmail={{ ...incoming, id: 'next', toAddress: 'owner@work.test, next@example.test', ccAddress: null, subject: 'Next request' }} />);
    expect(recipients()).toMatchObject({ to: 'Client <client@example.test>', cc: 'next@example.test', subject: 'Re: Next request' });
  });

  it('uses the legacy username only without a named source owner', () => {
    useEmailStore.setState({ accounts: [], activeAccountId: null, imapConfig: { username: 'legacy@example.test' } });
    const legacy = { ...incoming, accountId: undefined, toAddress: 'legacy@example.test, external@example.test', ccAddress: null };
    const view = render(<InlineReply {...props} replyToEmail={legacy} />);
    expect(recipients()).toMatchObject({ to: 'Client <client@example.test>', cc: 'external@example.test' });
    view.rerender(<InlineReply {...props} replyToEmail={{ ...legacy, accountId: 'unavailable-owner' }} />);
    expect(recipients()).toMatchObject({ to: 'Client <client@example.test>', cc: 'legacy@example.test, external@example.test' });
  });

  // Breaks (compose-5): the Bcc people of a reopened reply are gone, or are
  // there but unseen, and the save or the send leaves them out.
  it('shows, saves and sends the Bcc people of a reopened draft', async () => {
    const draft = { to: 'saved@example.test', cc: '', bcc: 'boss@example.test', subject: 'Re: Quote', htmlContent: '<p>Saved draft.</p>', attachments: [] };
    const view = render(<InlineReply {...props} draft={draft} />);
    const row = view.find('input[placeholder="Bcc recipients"]') as HTMLInputElement;
    expect(row.value).toBe('boss@example.test');
    expect(recipients()).toMatchObject({ bcc: 'boss@example.test' });
    typeInto(row, 'boss@example.test, legal@example.test');
    view.find('.ProseMirror, [tabindex="-1"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
    await settle();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({
      bcc: ['boss@example.test', 'legal@example.test'],
      draft: expect.objectContaining({ bcc: 'boss@example.test, legal@example.test', subject: 'Re: Quote' }),
    }));
  });

  // Breaks (gaps-10): a reply drafted as an alias goes on, and out, as the
  // account's main address; or as an alias that belongs to another account.
  it.each([['its alias', 'SALES@work.test', 'sales@work.test'], ['its own address', 'owner@work.test', undefined], ['another account’s alias', 'alias@home.test', undefined]])(
    'goes on as %s', async (_name, from, expected) => {
      const draft = { to: 'saved@example.test', cc: '', from, htmlContent: '<p>Saved draft.</p>', attachments: [] };
      const view = render(<InlineReply {...props} draft={draft} />);
      expect((h.autosave.mock.lastCall?.[0] as { unsent: { from?: string } }).unsent.from).toBe(expected);
      expect(view.container.textContent?.includes('sales@work.test')).toBe(!!expected);
      view.find('[tabindex="-1"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
      await settle();
      expect(h.send.mock.lastCall?.[0]).toMatchObject({ accountId: 'work', from: expected, draft: { from: expected } });
    });

  // Breaks: an ordinary reply grows an empty Bcc row nobody asked for, or the
  // shortcut for it does nothing.
  it('opens the Bcc row on Cmd/Ctrl+Shift+B only', async () => {
    const view = render(<InlineReply {...props} />);
    expect(view.find('input[placeholder="Bcc recipients"]')).toBeNull();
    act(() => { view.find('[tabindex="-1"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, shiftKey: true, bubbles: true })); });
    expect(view.find('input[placeholder="Bcc recipients"]')).not.toBeNull();
  });

  // Breaks (compose-6): a reply reopened by Undo, or proposed by the AI, goes
  // out with an empty subject the user cannot see.
  it.each([[undefined, 'Requested quote', 'Re: Requested quote'], ['  ', 'RE: Quote', 'RE: Quote'], ['My own', 'Quote', 'My own'], ['', '', '']])(
    'gives a draft with subject %j answering %j the subject %j', (subject, answered, expected) => {
      const draft = { to: 'saved@example.test', cc: '', subject, htmlContent: '<p>Saved draft.</p>', attachments: [] };
      render(<InlineReply {...props} replyToEmail={{ ...incoming, subject: answered }} draft={draft} />);
      expect(recipients().subject).toBe(expected);
    });
});

// What breaks if this block fails: the user sends a reply to an address the
// writer of the message chose, and nothing on the screen said so. The AI's saved
// draft is opened here like any draft, so this is the only place that can say it.
describe('InlineReply — a reply that goes where the message asks', () => {
  const asked = { ...incoming, fromAddress: 'no-reply@shop.test', toAddress: 'owner@work.test', ccAddress: null, replyTo: 'desk@elsewhere.test' };
  const saved = (to: string) => ({ to, cc: '', htmlContent: '<p>Saved draft.</p>', attachments: [], draftMessageId: '<saved@test>' });
  const note = (view: ReturnType<typeof render>) => view.container.querySelector('[role="note"]');

  it('says so on a saved draft, in full, with a warning when it is another domain', () => {
    const view = render(<InlineReply {...props} mode="reply" replyToEmail={asked} draft={saved('desk@elsewhere.test')} />);
    expect(note(view)!.textContent).toBe(
      'This reply goes to desk@elsewhere.test, because the message asks for answers there. It does not go to the sender, no-reply@shop.test.');
    expect(note(view)!.className).toContain('amber');
    expect(note(view)!.outerHTML).not.toContain('truncate');
  });

  // The same sentence on a reply the user started; a stranger at the sender's own
  // mail provider is still somebody else.
  it('says so on any reply, also within one domain', () => {
    const view = render(<InlineReply {...props} mode="reply" replyToEmail={{ ...asked, fromAddress: 'alice@gmail.com', replyTo: 'other.box@gmail.com' }} />);
    expect(note(view)!.textContent).toContain('goes to other.box@gmail.com');
    expect(note(view)!.className).not.toContain('amber');
  });

  it('names a person written with a quoted name, and does not deny a sender who gets it too', () => {
    const view = render(<InlineReply {...props} mode="reply" replyToEmail={asked} draft={saved('"Dr. Desk" <Desk@elsewhere.test>, no-reply@shop.test')} />);
    expect(note(view)!.textContent).toBe('This reply goes to Desk@elsewhere.test, because the message asks for answers there.');
  });

  // A notice that is always there is one nobody reads.
  it('says nothing when the reply goes to the sender, or to people the user chose', () => {
    const view = render(<InlineReply {...props} mode="reply" replyToEmail={{ ...asked, replyTo: 'No-Reply@shop.test' }} />);
    expect(note(view)).toBeNull();
    view.rerender(<InlineReply {...props} mode="reply" replyToEmail={{ ...asked, id: 'plain', replyTo: null }} />);
    expect(note(view)).toBeNull();
    const chosen = render(<InlineReply {...props} mode="reply" replyToEmail={asked} draft={saved('colleague@work.test')} />);
    expect(note(chosen)).toBeNull();
  });
});
