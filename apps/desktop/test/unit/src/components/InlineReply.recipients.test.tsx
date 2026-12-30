// @vitest-environment happy-dom
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ autosave: vi.fn(), send: vi.fn(), editor: vi.fn() }));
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
vi.mock('../../../../src/components/RichTextEditor', () => ({ RichTextEditor: (editor: unknown) => { h.editor(editor); return null; } }));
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
import type { MentionPerson, Mentions } from '../../../../src/utils/mention-people';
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

// What breaks if this block fails: "@" in a reply does not offer the people it goes
// to, or somebody is named in it who never gets it.
describe('InlineReply — people mentioned in the text', () => {
  const mentions = () => (h.editor.mock.lastCall![0] as { mentions: Mentions }).mentions;
  const person = (email: string, name: string | null = null): MentionPerson => ({ email, name, displayName: null });
  const mention = (whom: MentionPerson) => act(() => mentions().onMention(whom));
  const takeBack = (whom: MentionPerson) => { let got: boolean | undefined; act(() => { got = mentions().onMentionUndone(whom); }); return got; };
  const write = (html: string) => act(() => { (h.editor.mock.lastCall![0] as { onChange: (html: string, text: string) => void }).onChange(html, 'text'); });
  const toField = (view: ReturnType<typeof render>) => view.find('input[placeholder="Recipients"]') as HTMLInputElement | null;

  // THE report: the person in Cc was not offered.
  it('offers To first, then Cc', () => {
    render(<InlineReply {...props} />);
    expect(mentions().people.map(({ email, field }) => [email, field])).toEqual([
      ['client@example.test', 'To'], ['active@home.test', 'Cc'], ['teammate@example.test', 'Cc'],
    ]);
  });

  // THE report again, answering the sender alone: whoever else is on the message was offered only if they are a contact.
  it('offers who else is on the message, but not the user, and adds them when chosen', () => {
    render(<InlineReply {...props} mode="reply" />);
    expect(mentions().people.map(({ email, field }) => [email, field])).toEqual([
      ['client@example.test', 'To'], ['active@home.test', undefined], ['teammate@example.test', undefined],
    ]);
    mention(person('teammate@example.test', 'Team Mate'));
    expect(recipients()).toMatchObject({ to: 'Client <client@example.test>, Team Mate <teammate@example.test>', cc: '' });
  });

  // Breaks: a person who is in Cc already is written into To as well.
  it('leaves the recipients alone for somebody who gets the mail already', () => {
    const view = render(<InlineReply {...props} />);
    mention(person('Teammate@Example.test', 'Team Mate'));
    expect(recipients()).toMatchObject({ to: 'Client <client@example.test>', cc: 'active@home.test, teammate@example.test' });
    expect(toField(view)).toBeNull();
  });

  // Breaks: a colleague is asked in the text and never gets the mail, or is added where the user does not see it.
  it('puts somebody else into To, once, and shows the field', () => {
    const view = render(<InlineReply {...props} />);
    mention(person('abhi@example.test', 'KURIAN, abhilash'));
    expect(recipients().to).toBe('Client <client@example.test>, "Kurian, Abhilash" <abhi@example.test>');
    expect(toField(view)!.value).toBe(recipients().to);
    expect(mentions().people.at(1)).toMatchObject({ email: 'abhi@example.test', field: 'To' });
    mention(person('abhi@example.test', 'KURIAN, abhilash'));
    expect(recipients().to.match(/abhi@example\.test/g)).toHaveLength(1);
  });

  // THE wrong recipient: somebody chosen by mistake and taken back with Undo still got the mail.
  // The other way round: Undo must take nobody away who was there before, or whom the user has changed.
  it('takes somebody out of To again after an Undo, and nobody else', () => {
    render(<InlineReply {...props} />);
    mention(person('abhi@example.test', 'KURIAN, abhilash'));
    mention(person('neha@example.test'));
    takeBack(person('abhi@example.test', 'KURIAN, abhilash'));
    expect(recipients().to).toBe('Client <client@example.test>, neha@example.test');
    mention(person('client@example.test'));
    takeBack(person('client@example.test'));
    expect(recipients().to).toBe('Client <client@example.test>, neha@example.test');
    typeInto(document.querySelector('input[placeholder="Recipients"]'), 'Neha <neha@example.test>');
    takeBack(person('neha@example.test'));
    expect(recipients().to).toBe('Neha <neha@example.test>');
  });

  // THE missing recipient: after Reply All the text still asked them something, and they got no mail.
  it('keeps who is mentioned when the reply goes to everybody, unless the user took them out', () => {
    const view = render(<InlineReply {...props} mode="reply" />);
    mention(person('abhi@example.test', 'Abhi'));
    mention(person('teammate@example.test', 'Team Mate'));
    mention(person('neha@example.test'));
    write(['abhi', 'teammate', 'neha'].map((name) => `<a href="mailto:${name}@example.test">@${name}</a>`).join(' '));
    typeInto(toField(view), recipients().to.replace(', neha@example.test', ', typed@example.test'));
    view.rerender(<InlineReply {...props} mode="replyAll" />);
    // The team mate is in Cc by now, once.
    expect(recipients()).toMatchObject({ to: 'Client <client@example.test>, Abhi <abhi@example.test>', cc: 'active@home.test, teammate@example.test' });
    // Back again the team mate is not in Cc any more, and the text still asks them.
    view.rerender(<InlineReply {...props} mode="reply" />);
    expect(recipients()).toMatchObject({ to: 'Client <client@example.test>, Abhi <abhi@example.test>, teammate@example.test', cc: '' });
  });

  // THE missing recipient after AI Polish: the name stays in the text without its link, and only Undo may take the person out.
  it('keeps whom a mention added when the text has no link to them any more', () => {
    const view = render(<InlineReply {...props} mode="reply" />);
    mention(person('Abhi@example.test', 'Abhi'));
    write('<p>@Abhi, could you please check?</p>');
    view.rerender(<InlineReply {...props} mode="replyAll" />);
    expect(recipients().to).toBe('Client <client@example.test>, Abhi <Abhi@example.test>');
    takeBack(person('Abhi@example.test', 'Abhi'));
    expect(recipients().to).toBe('Client <client@example.test>');
  });

  // The same for somebody on the message: in Cc for Reply All, they were forgotten on the way back to Reply.
  it('keeps them there and back when they are in Cc meanwhile', () => {
    const view = render(<InlineReply {...props} mode="reply" />);
    const everybodyAndBack = () => {
      view.rerender(<InlineReply {...props} mode="replyAll" />);
      expect(recipients()).toMatchObject({ to: 'Client <client@example.test>', cc: 'active@home.test, teammate@example.test' });
      view.rerender(<InlineReply {...props} mode="reply" />);
      return recipients().to;
    };
    mention(person('teammate@example.test', 'Team Mate'));
    write('<p>@Team Mate, could you please check?</p>');
    expect(everybodyAndBack()).toBe('Client <client@example.test>, teammate@example.test');
    expect(everybodyAndBack()).toBe('Client <client@example.test>, teammate@example.test');
    // Undo still takes them out, and then they stay out.
    takeBack(person('teammate@example.test', 'Team Mate'));
    expect(recipients().to).toBe('Client <client@example.test>');
    expect(everybodyAndBack()).toBe('Client <client@example.test>');
  });

  // THE extra recipient nobody saw: from Reply All to Reply the box named the sender and "+1",
  // and Undo of the mention left that one on the mail.
  it('shows who stays because of a mention, and Undo takes them out, but nobody typed in', () => {
    const view = render(<InlineReply {...props} />);
    mention(person('teammate@example.test', 'Team Mate'));
    write('<a href="mailto:teammate@example.test">@Team Mate</a>');
    expect(toField(view)).toBeNull();
    view.rerender(<InlineReply {...props} mode="reply" />);
    expect(toField(view)!.value).toBe('Client <client@example.test>, teammate@example.test');
    expect(takeBack(person('teammate@example.test', 'Team Mate'))).toBe(true);
    expect(recipients().to).toBe('Client <client@example.test>');

    typeInto(toField(view), 'Client <client@example.test>, hand@example.test');
    mention(person('hand@example.test'));
    write('<a href="mailto:hand@example.test">@Hand</a>');
    view.rerender(<InlineReply {...props} mode="replyAll" />);
    takeBack(person('hand@example.test'));
    expect(recipients().to).toBe('Client <client@example.test>, hand@example.test');
  });

  // Breaks: the box opens its fields at every change between Reply and Reply All.
  it('keeps the fields folded when nobody stays', () => {
    const view = render(<InlineReply {...props} />);
    view.rerender(<InlineReply {...props} mode="reply" />);
    expect(toField(view)).toBeNull();
  });

  // Breaks: Redo writes to somebody the user has taken out of To by hand.
  it('says of somebody removed by hand that they were not to get the mail', () => {
    const view = render(<InlineReply {...props} />);
    mention(person('Abhi@example.test', 'Abhi'));
    typeInto(toField(view), 'Client <client@example.test>');
    expect(takeBack(person('Abhi@example.test', 'Abhi'))).toBe(false);
  });

  // Breaks: a person in To and in Cc stands in To twice, in the field and in the saved draft.
  it('has somebody from To and Cc in To once', () => {
    const view = render(<InlineReply {...props} />);
    fire(view.all('button').find(button => button.textContent?.startsWith('Cc:'))!, 'click');
    typeInto(toField(view), 'Client <client@example.test>, teammate@example.test');
    write('<a href="mailto:teammate@example.test">@Team Mate</a>');
    view.rerender(<InlineReply {...props} mode="reply" />);
    expect(recipients().to).toBe('Client <client@example.test>, teammate@example.test');
  });

  // THE extra recipient, answering the sender alone: somebody the QUOTED message links or mentions stayed on the mail.
  it('keeps nobody because of what a reopened draft quotes', () => {
    const quote = '<div class="gmail_quote"><a href="mailto:teammate@example.test">@Team Mate</a> wrote:</div>';
    const htmlContent = `<p><a href="mailto:active@home.test">@Active</a> see below</p>${quote}`;
    const draft = { to: 'client@example.test', cc: 'active@home.test, teammate@example.test', subject: 'Re: Quote', htmlContent, attachments: [] };
    const view = render(<InlineReply {...props} draft={draft} />);
    view.rerender(<InlineReply {...props} draft={draft} mode="reply" />);
    expect(recipients()).toMatchObject({ to: 'Client <client@example.test>, active@home.test', cc: '' });
  });

  // Breaks: the person answered stands in To twice.
  it('has the person answered in To once when they are mentioned', () => {
    const view = render(<InlineReply {...props} mode="reply" />);
    write('<a href="mailto:client@example.test">@Client</a>');
    view.rerender(<InlineReply {...props} mode="replyAll" />);
    expect(recipients().to).toBe('Client <client@example.test>');
  });

  // Breaks: a person in Bcc is written into To, where everybody reads the name.
  it('leaves somebody in Bcc there', () => {
    const draft = { to: 'client@example.test', cc: '', bcc: 'boss@example.test', subject: 'Re: Quote', htmlContent: '<p>x</p>', attachments: [] };
    render(<InlineReply {...props} draft={draft} />);
    expect(mentions().people).toContainEqual(expect.objectContaining({ email: 'boss@example.test', field: 'Bcc' }));
    mention(person('boss@example.test', 'Boss'));
    expect(recipients()).toMatchObject({ to: 'client@example.test', bcc: 'boss@example.test' });
  });

  // THE Bcc everybody could read: Reply All and back wrote somebody from Bcc into To, because the text mentions them.
  it('leaves somebody in Bcc there when the answer goes to everybody, and back', () => {
    const draft = { to: 'client@example.test', cc: '', bcc: 'teammate@example.test', subject: 'Re: Quote', htmlContent: '<p>x</p>', attachments: [] };
    const view = render(<InlineReply {...props} draft={draft} mode="reply" />);
    write('<a href="mailto:teammate@example.test">@Team Mate</a>');
    view.rerender(<InlineReply {...props} draft={draft} mode="replyAll" />);
    view.rerender(<InlineReply {...props} draft={draft} mode="reply" />);
    expect(recipients()).toMatchObject({ to: 'Client <client@example.test>', cc: '', bcc: 'teammate@example.test' });
  });

  // Breaks: an Undo takes out somebody the user has put into To since.
  it('leaves somebody in To whom the user added after an Undo', () => {
    render(<InlineReply {...props} />);
    mention(person('abhi@example.test', 'Abhi'));
    takeBack(person('abhi@example.test', 'Abhi'));
    typeInto(document.querySelector('input[placeholder="Recipients"]'), 'Client <client@example.test>, Abhi <abhi@example.test>');
    mention(person('abhi@example.test', 'Abhi'));
    takeBack(person('abhi@example.test', 'Abhi'));
    expect(recipients().to).toBe('Client <client@example.test>, Abhi <abhi@example.test>');
  });

  // Breaks: with an empty To the mail goes out to ", Abhi <…>".
  it('is the first one in an empty To', () => {
    render(<InlineReply {...props} />);
    fire(document.querySelectorAll('button').item([...document.querySelectorAll('button')].findIndex((button) => button.textContent?.startsWith('Cc:'))), 'click');
    typeInto(document.querySelector('input[placeholder="Recipients"]'), ' ');
    mention(person('abhi@example.test'));
    expect(recipients().to).toBe('abhi@example.test');
  });
});
