// @vitest-environment happy-dom
import type { EmailRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { invitationIcs } from '../../../../helpers/invitation-ics';
import { cleanup, render, settle, type Mounted } from '../../../../helpers/render';

import { ELEVEN_AM, email, TEN_AM } from './email-fixture';
import { readerContext } from './reader-views-fixture';

/**
 * The invitation card in the three ways a message is shown: the first card, the
 * messages below it and the chat. Each must name the message's account, or main
 * is never asked and Accept, Tentative and Decline are not there.
 */
vi.mock('@sarv-in/email-chat-view', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  MailChatView: ({ messages, renderFooter }: { messages: readonly { id: string }[]; renderFooter: (message: unknown) => React.ReactNode }) => (
    <div data-testid="chat">{messages.map((message) => <div key={message.id} data-bubble={message.id}>{renderFooter(message)}</div>)}</div>
  ),
}));
vi.mock('../../../../../src/components/SandboxedEmailBody', () => ({ SandboxedEmailBody: () => null }));
vi.mock('../../../../../src/components/email-detail/EmailMenu', () => ({ EmailMenu: () => null, EmailMenuPopover: () => null }));
vi.mock('../../../../../src/components/InlineReply', () => ({ InlineReply: () => null }));
vi.mock('../../../../../src/components/InlineForward', () => ({ InlineForward: () => null }));
vi.mock('../../../../../src/components/attachment-viewer/AttachmentChips', () => ({
  AttachmentChips: (props: { accountId?: string }) => <div data-attachments-of={props.accountId ?? 'nobody'} />,
}));
vi.mock('../../../../../src/services/ai-service', () => ({ isSignatureDetectionEnabled: () => false }));
vi.mock('../../../../../src/services/image-cache', () => ({ resolveRefsInHtml: (html: string) => html, populateCacheFromBody: vi.fn() }));
vi.mock('../../../../../src/utils/sender-identity', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useSenderIdentity: () => null,
}));

let store: Record<string, unknown> = {};
vi.mock('../../../../../src/store/email-store', () => ({
  useEmailStore: Object.assign(
    (select?: (state: Record<string, unknown>) => unknown) => (select ? select(store) : store),
    { getState: () => store, setState: vi.fn() },
  ),
}));

const { EmailCard } = await import('../../../../../src/components/email-detail/EmailCard');
const { ThreadList } = await import('../../../../../src/components/email-detail/ThreadList');
const { ThreadChatView } = await import('../../../../../src/components/email-detail/ThreadChatView');

const meeting = {
  id: 'i1', accountId: 'a', accountEmail: 'me@acme.example', uid: 'u', organizer: 'o@acme.example', eventId: 'ev', calendarId: 'local',
  title: 'Team planning', startMs: Date.parse('2026-01-05T10:00Z'), endMs: Date.parse('2026-01-05T11:00Z'), timeZone: 'UTC', allDay: false,
  recurrence: false, response: 'needs-action', cancelled: false, sequence: 0, dtstampMs: 0, versionToken: 'v1',
};
const invitation = vi.fn();
const getCalendarInvite = vi.fn();

const plain = email({ id: 'm1', date: TEN_AM, rawBody: '<p>Shall we meet?</p>', cleanBody: 'Shall we meet?', calendarIcs: '' });
const invited = (over: Partial<EmailRecord> = {}) =>
  email({ id: 'm2', date: ELEVEN_AM, rawBody: '<p>Here is the invitation.</p>', cleanBody: 'Here.', calendarIcs: invitationIcs(), ...over });

const answers = (view: Mounted) => view.all('[aria-label="Respond to invitation"] button').map((button) => button.textContent);

beforeEach(() => {
  store = { threadEmails: [plain], threadAccountId: 'acct-b', viewAccountId: null, activeAccountId: 'acct-active', clearSelectedEmail: vi.fn() };
  invitation.mockReset().mockResolvedValue({ success: true, data: meeting });
  getCalendarInvite.mockReset().mockResolvedValue({ success: true, ics: null });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    emails: { getCalendarInvite },
    calendar: { invitation, onChanged: () => () => {} },
  };
});
afterEach(cleanup);

const views = [
  ['the first card', (message: EmailRecord) => <EmailCard ctx={readerContext([message])} />],
  ['a message below it', (message: EmailRecord) => <ThreadList ctx={readerContext([plain, message])} />],
  ['the chat', (message: EmailRecord) => <ThreadChatView ctx={readerContext([plain, message], { chatViewActive: true })} />],
] as const;

describe.each(views)('an invitation in %s', (_name, draw) => {
  // Breaks: an invitation can be read but not answered, or shows no time at all.
  it('can be answered, in the account the conversation was read from', async () => {
    const view = render(draw(invited()));
    await settle();
    expect(answers(view)).toEqual(['Accept', 'Tentative', 'Decline']);
    expect(invitation.mock.calls).toEqual([[{ accountId: 'acct-b', emailId: 'm2' }]]);
  });

  // Breaks: with a single account set up no invitation can be answered anywhere.
  it('names the active account when nothing else says whose it is', async () => {
    store = { ...store, threadEmails: [], threadAccountId: null };
    const view = render(draw(invited()));
    await settle();
    expect(answers(view)).toHaveLength(3);
    expect(invitation).toHaveBeenCalledWith({ accountId: 'acct-active', emailId: 'm2' });
  });

  // Breaks: in All Inboxes the answer goes out from the wrong account.
  it('names the message\'s own account in All Inboxes', async () => {
    render(draw(invited({ accountId: 'acct-own' } as Partial<EmailRecord>)));
    await settle();
    expect(invitation).toHaveBeenCalledWith({ accountId: 'acct-own', emailId: 'm2' });
  });
});

describe('messages that are no invitation', () => {
  // Breaks: opening a long conversation asks the server for every message of it.
  it.each(views.slice(1))('asks nothing about them in %s', async (_name, draw) => {
    render(draw(email({ id: 'm2', date: ELEVEN_AM, rawBody: '<p>Fine.</p>', cleanBody: 'Fine.' })));
    await settle();
    expect(getCalendarInvite).not.toHaveBeenCalled();
    expect(invitation).not.toHaveBeenCalled();
  });

  // Breaks: an invitation whose calendar file was never read shows no card below the first message.
  it.each(views.slice(1))('looks into a calendar file that was never read in %s', async (_name, draw) => {
    getCalendarInvite.mockResolvedValue({ success: true, ics: invitationIcs() });
    const view = render(draw(invited({ calendarIcs: null, hasAttachments: true, attachmentNames: '["invite.ics"]' } as Partial<EmailRecord>)));
    await settle();
    expect(getCalendarInvite.mock.calls).toEqual([['m2', 'acct-b']]);
    expect(answers(view)).toHaveLength(3);
  });

  // Breaks: a reply that quotes an invitation mail offers to answer it a second time.
  it('draws the card once in the chat when a later message quotes the invitation', async () => {
    const quoting = email({
      id: 'm3', date: ELEVEN_AM + 60, fromAddress: 'bob@acme.example',
      rawBody: `<p>See you there, looking forward to the planning.</p><div class="gmail_quote"><div class="gmail_attr">On Tue, 3 Mar 2026 at 09:00, Alice Chen &lt;alice@acme.example&gt; wrote:<br></div><blockquote class="gmail_quote"><p>An older message by Alice with enough words in it to be a message of its own.</p></blockquote></div>`,
      calendarIcs: '',
    });
    const view = render(<ThreadChatView ctx={readerContext([plain, invited(), quoting], { chatViewActive: true })} />);
    await settle();
    expect(view.all('[aria-label="Respond to invitation"]')).toHaveLength(1);
    expect(view.find('[data-bubble="m2"] [aria-label="Respond to invitation"]')).not.toBeNull();
  });
});

describe('the files of a message', () => {
  // Breaks: a file of a mail opened in All Inboxes is looked for in the active account.
  it('are asked for in its own account, in the first card and below it', () => {
    const files = { hasAttachments: true, attachmentCount: 1, attachmentNames: '["plan.pdf"]', attachmentSizes: '[10]' };
    const card = render(<EmailCard ctx={readerContext([email({ id: 'm1', date: TEN_AM, rawBody: '<p>x</p>', ...files })], { attachments: [{ name: 'plan.pdf', size: '10 B' }] })} />);
    expect(card.find('[data-attachments-of]')?.dataset.attachmentsOf).toBe('acct-b');
    card.unmount();
    const list = render(<ThreadList ctx={readerContext([plain, invited(files as Partial<EmailRecord>)])} />);
    expect(list.find('[data-attachments-of]')?.dataset.attachmentsOf).toBe('acct-b');
  });
});
